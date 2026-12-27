import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { isUUID } from 'class-validator';
import {
  EventBusService,
  type FormSubmittedPayload,
} from '../integrations/event-bus.service';
import {
  FORM_SUBMISSION_RECAPTCHA_ACTION,
  RecaptchaService,
} from '../integrations/recaptcha.service';
import { DbService } from '../db.service';
import { Prisma } from '../generated/prisma/client';
import { FieldType, FormStatus } from '../generated/prisma/enums';
import type { Actor } from '../auth';
import {
  DefinitionDto,
  KEY_PATTERN,
  PageDto,
  ReportDatesDto,
  SubmissionDto,
} from './dto';
import {
  buildReportView,
  csvCell,
  reportDateRange,
  reportViewName,
} from './reporting';
import {
  validateAnswers,
  validateDefinition,
  type ValidatedAnswer,
} from './validation';

const definitionInclude = {
  form: true,
  fields: {
    orderBy: { position: 'asc' },
    include: { options: { orderBy: { position: 'asc' } } },
  },
} satisfies Prisma.FormVersionInclude;
type Definition = Prisma.FormVersionGetPayload<{
  include: typeof definitionInclude;
}>;

/** Processor action that classifies submissions (forms-processor-v6 ADR 0001). */
const CLASSIFY_ACTION = 'ai-classify';
const UNKNOWN_LABEL = 'UNKNOWN';

/** Processor action that emails through email-service-v6, which reports SendGrid message IDs back. */
const EMAIL_ACTION = 'sendgrid-email';
/** Report column listing each submission's SendGrid message IDs, after any classification columns. */
const SENDGRID_MESSAGES_COLUMN = 'sendgrid_message_ids';

/** Report columns appended for forms with AI classification, after the answer columns. */
const CLASSIFICATION_COLUMNS = [
  'classification',
  'classification_status',
  'classification_confidence',
  'classification_needs_review',
  'classification_run_id',
];
const CLASSIFICATION_LABELS: Record<string, string> = {
  classification: 'Classification',
  classification_status: 'Classification status',
  classification_confidence: 'Confidence',
  classification_needs_review: 'Needs review',
  classification_run_id: 'AI run',
};

/**
 * Maps a stored classification, or its absence, to report cells.
 * @param row The submission's classification row, or null when never classified.
 * @returns Cells keyed by CLASSIFICATION_COLUMNS; a missing row reports as UNKNOWN.
 * @throws Does not throw.
 */
export function classificationCells(
  row:
    | {
        label: string;
        status: string;
        confidence: Prisma.Decimal | null;
        needsReview: boolean | null;
        workflowRunId: string | null;
      }
    | null
    | undefined,
): Record<string, unknown> {
  return {
    classification: row?.label ?? UNKNOWN_LABEL,
    classification_status: row?.status ?? null,
    classification_confidence: row?.confidence?.toFixed() ?? null,
    classification_needs_review: row?.needsReview ?? null,
    classification_run_id: row?.workflowRunId ?? null,
  };
}

/**
 * Builds the relation filter for one label. UNKNOWN also matches submissions with no row.
 * @param label Validated classification label. @returns Prisma relation filter.
 * @throws Does not throw.
 */
export function classificationFilter(
  label: string,
): Prisma.SubmissionWhereInput {
  return label === UNKNOWN_LABEL
    ? {
        OR: [
          { classification: { is: null } },
          { classification: { is: { label: UNKNOWN_LABEL } } },
        ],
      }
    : { classification: { is: { label } } };
}

/** Manages immutable form revisions, publication, typed submission writes, optional Bus API events, and private reports. */
@Injectable()
export class FormsService {
  /**
   * Creates the domain service used by the HTTP controller.
   * @param db Shared Prisma connection. @param events Optional submission event publisher.
   * @param recaptcha Verifier for anonymous submissions. @throws No errors.
   */
  constructor(
    private readonly db: DbService,
    private readonly events: EventBusService,
    private readonly recaptcha: RecaptchaService,
  ) {}

  /**
   * Idempotently registers a specifically named form.
   * @param key Validated form key. @returns Stable form identity. @throws Database errors on persistence failure.
   */
  async createForm(key: string) {
    return this.db.form.upsert({ where: { key }, create: { key }, update: {} });
  }

  /**
   * Lists named forms and their version status for CMS/admin discovery.
   * @param after Optional previous key. @returns Up to 100 forms and the next key cursor.
   * @throws BadRequestException for unsafe cursors; database errors on read failure.
   */
  async listForms(after?: string) {
    if (after && !KEY_PATTERN.test(after))
      throw new BadRequestException('Invalid form cursor.');
    const forms = await this.db.form.findMany({
      where: after ? { key: { gt: after } } : {},
      orderBy: { key: 'asc' },
      take: 101,
      include: {
        versions: {
          orderBy: { version: 'desc' },
          select: { version: true, title: true, status: true, access: true },
        },
      },
    });
    const data = forms.slice(0, 100);
    return { data, nextCursor: forms.length > 100 ? data.at(-1)!.key : null };
  }

  /**
   * Lists published/retired forms for reporters without granting editing access.
   * @param after Optional form-key cursor. @returns Up to 100 named forms and a continuation key.
   * @throws BadRequestException for invalid cursors; propagates database read errors.
   */
  async reportDirectory(after?: string) {
    if (after && !KEY_PATTERN.test(after))
      throw new BadRequestException('Invalid form cursor.');
    const forms = await this.db.form.findMany({
      where: {
        ...(after ? { key: { gt: after } } : {}),
        versions: { some: { publishedAt: { not: null } } },
      },
      orderBy: { key: 'asc' },
      take: 101,
      select: {
        key: true,
        versions: {
          where: { publishedAt: { not: null } },
          orderBy: { version: 'desc' },
          take: 1,
          select: { title: true },
        },
      },
    });
    const data = forms
      .slice(0, 100)
      .map((form) => ({ key: form.key, title: form.versions[0].title }));
    return { data, nextCursor: forms.length > 100 ? data.at(-1)!.key : null };
  }

  /**
   * Reads a form across all published revisions, newest first with descending UUID ties, for the reports portal and CSV.
   * @param key Form key. @param page Inclusive dates and cursor pagination. @param snapshot Export upper timestamp bound.
   * @returns Stable union columns, typed rows, total matching count, and next cursor.
   * @throws NotFoundException for unknown forms; BadRequestException for invalid dates/cursors; database errors on failure.
   */
  async reportForm(key: string, page: PageDto, snapshot?: Date) {
    reportViewName(key, 1);
    const dates = reportDateRange(page);
    const form = await this.db.form.findUnique({
      where: { key },
      include: {
        versions: {
          where: { publishedAt: { not: null } },
          orderBy: { version: 'asc' },
          include: definitionInclude,
        },
      },
    });
    if (!form) throw new NotFoundException('Form not found.');
    // Forms routed through the processor's AI classification report its label.
    const classified =
      (await this.db.processorFlow.count({
        where: { formKey: key, action: CLASSIFY_ACTION },
      })) > 0;
    // Forms emailed by the processor report the SendGrid message IDs of their deliveries.
    const emailed =
      (await this.db.processorFlow.count({
        where: { formKey: key, action: EMAIL_ACTION },
      })) > 0;
    const where: Prisma.SubmissionWhereInput = {
      versionId: { in: form.versions.map((version) => version.id) },
      createdAt: { ...dates, ...(snapshot ? { lte: snapshot } : {}) },
      ...(classified && page.classification
        ? classificationFilter(page.classification)
        : {}),
    };
    if (
      page.after &&
      !(await this.db.submission.findFirst({
        where: { ...where, id: page.after },
      }))
    )
      throw new BadRequestException(
        'Cursor does not belong to this form and date range.',
      );
    const [submissions, total] = await Promise.all([
      this.db.submission.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: page.limit + 1,
        ...(page.after ? { cursor: { id: page.after }, skip: 1 } : {}),
        include: {
          answers: {
            include: {
              field: true,
              option: true,
              selections: { include: { option: true } },
            },
          },
          version: true,
          classification: classified,
        },
      }),
      this.db.submission.count({ where }),
    ]);
    const fields = [
      ...new Map(
        form.versions
          .flatMap((version) => version.fields)
          .map((field) => [field.key, field]),
      ).values(),
    ];
    const columns = [
      'submission_id',
      'submitted_at',
      'member_id',
      'source_page',
      'form_version',
      ...fields.map((field) => field.key),
      ...(classified ? CLASSIFICATION_COLUMNS : []),
      ...(emailed ? [SENDGRID_MESSAGES_COLUMN] : []),
    ];
    const pageSubmissions = submissions.slice(0, page.limit);
    const messageIds = emailed
      ? await this.sendgridMessageIds(pageSubmissions.map(({ id }) => id))
      : new Map<string, string[]>();
    const data = pageSubmissions.map((submission) => {
      const row: Record<string, unknown> = Object.fromEntries(
        columns.map((column) => [column, null]),
      );
      Object.assign(row, {
        submission_id: submission.id,
        submitted_at: submission.createdAt.toISOString(),
        member_id: submission.memberId,
        source_page: submission.sourcePage,
        form_version: submission.version.version,
      });
      for (const answer of submission.answers) {
        row[answer.field.key] =
          answer.type === FieldType.MULTI_SELECT
            ? answer.selections
                .sort((a, b) => a.option.position - b.option.position)
                .map((selection) => selection.option.key)
            : (answer.textValue ??
              answer.integerValue ??
              answer.decimalValue?.toFixed() ??
              answer.booleanValue ??
              answer.dateValue?.toISOString().slice(0, 10) ??
              answer.option?.key ??
              null);
      }
      if (classified)
        Object.assign(row, classificationCells(submission.classification));
      if (emailed)
        row[SENDGRID_MESSAGES_COLUMN] = messageIds.get(submission.id) ?? [];
      return row;
    });
    return {
      form: key,
      columns,
      labels: {
        ...Object.fromEntries(fields.map((field) => [field.key, field.label])),
        ...(classified ? CLASSIFICATION_LABELS : {}),
        ...(emailed ? { [SENDGRID_MESSAGES_COLUMN]: 'SendGrid logs' } : {}),
      },
      data,
      total,
      nextCursor:
        submissions.length > page.limit ? submissions[page.limit - 1].id : null,
    };
  }

  /**
   * Reads the SendGrid message IDs email-service-v6 reported for these submissions' processor deliveries.
   * Submission has no relation to the processor inbox, so deliveries are matched by submission ID.
   * @param submissionIds One report page of submissions.
   * @returns IDs per submission in send order; submissions without a reported send are absent.
   * @throws Database errors on failure.
   */
  private async sendgridMessageIds(
    submissionIds: string[],
  ): Promise<Map<string, string[]>> {
    const deliveries = submissionIds.length
      ? await this.db.processorDelivery.findMany({
          where: {
            submissionId: { in: submissionIds },
            sendgridMessageId: { not: null },
            // Only email deliveries report SendGrid sends.
            flow: { action: EMAIL_ACTION },
          },
          // PostgreSQL sorts NULLs first ascending; sends without a reported time go last.
          orderBy: [
            { emailSentAt: { sort: 'asc', nulls: 'last' } },
            { createdAt: 'asc' },
          ],
          select: { submissionId: true, sendgridMessageId: true },
        })
      : [];
    const ids = new Map<string, string[]>();
    for (const { submissionId, sendgridMessageId } of deliveries) {
      const list = ids.get(submissionId);
      if (list) list.push(sendgridMessageId!);
      else ids.set(submissionId, [sendgridMessageId!]);
    }
    return ids;
  }

  /**
   * Prepares a complete CSV export, validating the request before HTTP headers are sent.
   * @param key Form key. @param dates Inclusive date filters, without table pagination.
   * @returns Async CSV chunks with one header and all matching rows, fetched in bounded batches.
   * @throws The same errors as reportForm(); later database failures interrupt the response stream.
   */
  async exportForm(key: string, dates: ReportDatesDto) {
    const snapshot = new Date();
    const page: PageDto = { ...dates, limit: 1000 };
    const first = await this.reportForm(key, page, snapshot);
    return this.csvChunks(key, page, snapshot, first);
  }

  /**
   * Streams full-report CSV pages with backpressure and fixed columns from export start.
   * @param key Form key. @param page Validated dates. @param snapshot Upper time bound. @param first First report page.
   * @returns CSV chunks consumed by the HTTP stream. @throws Database errors if a later page cannot be read.
   */
  private async *csvChunks(
    key: string,
    page: PageDto,
    snapshot: Date,
    first: Awaited<ReturnType<FormsService['reportForm']>>,
  ) {
    const columns = first.columns;
    yield columns.map(csvCell).join(',') + '\r\n';
    let report = first;
    while (true) {
      yield report.data
        .map(
          (row) =>
            columns.map((column) => csvCell(row[column])).join(',') + '\r\n',
        )
        .join('');
      if (!report.nextCursor) return;
      report = await this.reportForm(
        key,
        { ...page, after: report.nextCursor },
        snapshot,
      );
    }
  }

  /**
   * Saves the next immutable draft or returns an identical retry of an existing revision.
   * @param key Existing form key. @param version Next sequential number. @param input Complete definition. @param actor Verified editor identity.
   * @returns Stored draft/publication metadata and public definition.
   * @throws BadRequestException for invalid definitions, NotFoundException for unknown forms, ConflictException for reused or nonsequential revisions.
   */
  async putVersion(
    key: string,
    version: number,
    input: DefinitionDto,
    actor: Actor,
  ) {
    reportViewName(key, version);
    validateDefinition(input);
    const normalized = {
      title: input.title,
      description: input.description ?? null,
      successMessage: input.successMessage,
      access: input.access,
      fields: input.fields.map((field, position) => ({
        key: field.key,
        label: field.label,
        helpText: field.helpText ?? null,
        type: field.type,
        required: field.required,
        position,
        maxLength: field.maxLength ?? null,
        minValue:
          field.minValue == null
            ? null
            : new Prisma.Decimal(field.minValue).toFixed(),
        maxValue:
          field.maxValue == null
            ? null
            : new Prisma.Decimal(field.maxValue).toFixed(),
        options: (field.options ?? []).map((o, optionPosition) => ({
          key: o.key,
          label: o.label,
          position: optionPosition,
        })),
      })),
    };
    const definitionHash = digest(normalized);
    return this.db.$transaction(async (tx) => {
      const formId = await this.lockForm(tx, key);
      const existing = await tx.formVersion.findUnique({
        where: { formId_version: { formId, version } },
        include: definitionInclude,
      });
      if (existing) {
        if (existing.definitionHash !== definitionHash)
          throw new ConflictException(
            'This version already contains a different definition. Use the next version number.',
          );
        return this.adminDefinition(existing);
      }
      const latest = await tx.formVersion.aggregate({
        where: { formId },
        _max: { version: true },
      });
      if (version !== (latest._max.version ?? 0) + 1)
        throw new ConflictException(
          'Use the next sequential version number, starting at 1.',
        );
      const { fields, ...metadata } = normalized;
      const created = await tx.formVersion.create({
        data: {
          ...metadata,
          formId,
          version,
          definitionHash,
          createdBy: actor.subject,
          fields: {
            create: fields.map(({ options, ...field }) => ({
              ...field,
              options: { create: options },
            })),
          },
        },
        include: definitionInclude,
      });
      return this.adminDefinition(created);
    });
  }

  /**
   * Fetches a revision for authenticated administration, including draft status.
   * @param key Form key. @param version Revision number. @returns Definition with lifecycle metadata.
   * @throws NotFoundException for unknown revisions; BadRequestException for invalid identifiers.
   */
  async getVersion(key: string, version: number) {
    return this.adminDefinition(await this.findVersion(this.db, key, version));
  }

  /**
   * Returns only the active public schema, excluding audit and database implementation fields.
   * @param key Form key. @returns Public definition consumed by embedded renderers.
   * @throws NotFoundException if the form has no active publication.
   */
  async getPublicForm(key: string) {
    const definition = await this.db.formVersion.findFirst({
      where: { form: { key }, status: FormStatus.PUBLISHED },
      include: definitionInclude,
    });
    if (!definition) throw new NotFoundException('Published form not found.');
    return publicDefinition(definition);
  }

  /**
   * Publishes a draft and its typed reporting view atomically, retiring the previous publication.
   * @param key Form key. @param version Draft number. @param actor Verified publisher.
   * @returns Published definition; identical publication retries return the same result.
   * @throws ConflictException for retired/obsolete drafts; NotFoundException for missing forms; database errors if view creation fails.
   */
  async publish(key: string, version: number, actor: Actor) {
    return this.db.$transaction(
      async (tx) => {
        const formId = await this.lockForm(tx, key);
        const definition = await this.findVersion(tx, key, version);
        if (definition.status === FormStatus.PUBLISHED)
          return this.adminDefinition(definition);
        if (definition.status === FormStatus.RETIRED)
          throw new ConflictException(
            'Retired versions cannot be republished. Create a new version.',
          );
        const newer = await tx.formVersion.findFirst({
          where: {
            formId,
            version: { gt: version },
            publishedAt: { not: null },
          },
        });
        if (newer)
          throw new ConflictException(
            'A newer version has already been published.',
          );
        await tx.formVersion.updateMany({
          where: { formId, status: FormStatus.PUBLISHED },
          data: {
            status: FormStatus.RETIRED,
            retiredAt: new Date(),
            retiredBy: actor.subject,
          },
        });
        // All DDL identifiers and literals are validated by buildReportView; no user SQL is accepted.
        await tx.$executeRawUnsafe(
          buildReportView(key, version, definition.id, definition.fields),
        );
        const published = await tx.formVersion.update({
          where: { id: definition.id },
          data: {
            status: FormStatus.PUBLISHED,
            publishedAt: new Date(),
            publishedBy: actor.subject,
          },
          include: definitionInclude,
        });
        return this.adminDefinition(published);
      },
      { timeout: 15000 },
    );
  }

  /**
   * Closes a published form while retaining its schema, submissions, and reporting view.
   * @param key Form key. @param version Published revision. @param actor Verified editor.
   * @returns Retired metadata, also for identical retries.
   * @throws ConflictException for drafts; NotFoundException for missing revisions.
   */
  async retire(key: string, version: number, actor: Actor) {
    return this.db.$transaction(async (tx) => {
      await this.lockForm(tx, key);
      const definition = await this.findVersion(tx, key, version);
      if (definition.status === FormStatus.DRAFT)
        throw new ConflictException('Only published versions can be retired.');
      if (definition.status === FormStatus.RETIRED)
        return this.adminDefinition(definition);
      const retired = await tx.formVersion.update({
        where: { id: definition.id },
        data: {
          status: FormStatus.RETIRED,
          retiredAt: new Date(),
          retiredBy: actor.subject,
        },
        include: definitionInclude,
      });
      return this.adminDefinition(retired);
    });
  }

  /**
   * Saves the typed submission atomically, then publishes requested events after commit.
   * @param key Form key. @param input Answer envelope with optional Kafka opt-in. @param idempotencyKey Caller-generated UUID. @param actor Optional verified member.
   * @returns Receipt without answers or identity; exact retries return the original receipt even after retirement.
   * @throws BadRequestException for invalid answers or a failed anonymous reCAPTCHA check; UnauthorizedException for missing member identity; ForbiddenException for machine submissions; ConflictException for stale versions or changed retry payloads; ServiceUnavailableException for Bus API failure (retry the same request).
   */
  async submit(
    key: string,
    input: SubmissionDto,
    idempotencyKey: string,
    actor?: Actor,
  ) {
    if (!isUUID(idempotencyKey, '4'))
      throw new BadRequestException(
        'Idempotency-Key must be a random UUID v4.',
      );
    if (actor?.machine)
      throw new ForbiddenException(
        'Machine tokens cannot submit visitor forms.',
      );
    // Signed-in members are already identified; anonymous visitors must pass reCAPTCHA.
    // The token is single-use, so it is not part of the idempotent request hash.
    if (!actor?.memberId)
      await this.recaptcha.verify(
        input.recaptchaToken,
        FORM_SUBMISSION_RECAPTCHA_ACTION,
      );
    const result = await this.db.$transaction(
      async (tx) => {
        await this.lockForm(tx, key);
        const definition = await this.findVersion(tx, key, input.version);
        if (definition.access === 'MEMBER' && !actor?.memberId)
          throw new UnauthorizedException(
            'Sign in with a Topcoder member token to submit this form.',
          );
        const validated = validateAnswers(definition.fields, input.answers);
        const requestHash = digest({
          version: input.version,
          // Preserve hashes for existing submissions that did not request Kafka.
          ...(input.kafka === true ? { kafka: true } : {}),
          memberId: actor?.memberId ?? null,
          sourcePage: input.sourcePage ?? null,
          answers: validated.map(({ field, value }) => [field.key, value]),
        });
        const eventData = {
          formKey: key,
          memberId: actor?.memberId ?? null,
          sourcePage: input.sourcePage ?? null,
          answers: Object.fromEntries(
            validated.map(({ field, value }) => [field.key, value]),
          ),
        };
        const existing = await tx.submission.findUnique({
          where: {
            versionId_idempotencyKey: {
              versionId: definition.id,
              idempotencyKey,
            },
          },
        });
        if (existing) {
          if (existing.requestHash !== requestHash)
            throw new ConflictException(
              'Idempotency-Key was already used for a different submission.',
            );
          return {
            eventData,
            id: existing.id,
            version: input.version,
            submittedAt: existing.createdAt,
          };
        }
        if (definition.status !== FormStatus.PUBLISHED)
          throw new ConflictException(
            'This form version is no longer accepting submissions. Reload the form.',
          );
        const submission = await tx.submission.create({
          data: {
            versionId: definition.id,
            idempotencyKey,
            requestHash,
            memberId: actor?.memberId,
            sourcePage: input.sourcePage,
            ...(input.kafka === true ? { event: { create: {} } } : {}),
          },
        });
        for (const answer of validated)
          await this.writeAnswer(tx, submission.id, definition.id, answer);
        return {
          eventData,
          id: submission.id,
          version: input.version,
          submittedAt: submission.createdAt,
        };
      },
      { timeout: 15000 },
    );
    const { eventData, ...receipt } = result;
    if (input.kafka === true) {
      await this.publishSubmission({
        ...eventData,
        submissionId: receipt.id,
        version: receipt.version,
        submittedAt: receipt.submittedAt.toISOString(),
      });
    }
    return receipt;
  }

  /**
   * Serializes delivery attempts for a committed submission across service replicas.
   * @param payload Validated submission data with its stable receipt identity.
   * @returns Nothing once delivery is recorded or was already completed.
   * @throws Bus API or database errors; an identical submission retry resumes delivery.
   */
  private async publishSubmission(
    payload: FormSubmittedPayload,
  ): Promise<void> {
    await this.db.$transaction(
      async (tx) => {
        const [event] = await tx.$queryRaw<{ publishedAt: Date | null }[]>`
        SELECT "publishedAt" FROM "forms"."SubmissionEvent"
        WHERE "submissionId" = ${payload.submissionId}::uuid FOR UPDATE
      `;
        if (!event) throw new Error('Submission event receipt is missing.');
        if (event.publishedAt) return;
        await this.events.publishSubmission(payload);
        await tx.submissionEvent.update({
          where: { submissionId: payload.submissionId },
          data: { publishedAt: new Date() },
        });
      },
      { timeout: 15000 },
    );
  }

  /**
   * Reads a bounded submission page with stable named columns for private reporting.
   * @param key Form key. @param version Published or retired revision. @param page Page size, inclusive UTC dates, and optional prior receipt ID.
   * @returns Column metadata, rows, and next cursor; numeric decimals are exact strings.
   * @throws BadRequestException for a cursor outside this version; ConflictException for drafts; NotFoundException for missing forms.
   */
  async report(key: string, version: number, page: PageDto) {
    const dates = reportDateRange(page);
    const definition = await this.findVersion(this.db, key, version);
    if (definition.status === FormStatus.DRAFT)
      throw new ConflictException('Draft versions have no submission report.');
    if (
      page.after &&
      !(await this.db.submission.findFirst({
        where: { id: page.after, versionId: definition.id, createdAt: dates },
      }))
    )
      throw new BadRequestException(
        'Cursor does not belong to this form version.',
      );
    const submissions = await this.db.submission.findMany({
      where: { versionId: definition.id, createdAt: dates },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: page.limit + 1,
      ...(page.after ? { cursor: { id: page.after }, skip: 1 } : {}),
      include: {
        answers: {
          include: { option: true, selections: { include: { option: true } } },
        },
      },
    });
    const data = submissions.slice(0, page.limit).map((submission) => {
      const row: Record<string, unknown> = {
        submission_id: submission.id,
        submitted_at: submission.createdAt.toISOString(),
        member_id: submission.memberId,
        source_page: submission.sourcePage,
        form_version: version,
      };
      for (const field of definition.fields) {
        const answer = submission.answers.find((a) => a.fieldId === field.id);
        row[field.key] = !answer
          ? null
          : answer.type === FieldType.MULTI_SELECT
            ? answer.selections
                .sort((a, b) => a.option.position - b.option.position)
                .map((s) => s.option.key)
            : (answer.textValue ??
              answer.integerValue ??
              answer.decimalValue?.toFixed() ??
              answer.booleanValue ??
              answer.dateValue?.toISOString().slice(0, 10) ??
              answer.option?.key ??
              null);
      }
      return row;
    });
    return {
      form: key,
      version,
      view: reportViewName(key, version),
      columns: [
        'submission_id',
        'submitted_at',
        'member_id',
        'source_page',
        'form_version',
        ...definition.fields.map((f) => f.key),
      ],
      data,
      nextCursor:
        submissions.length > page.limit ? submissions[page.limit - 1].id : null,
    };
  }

  /**
   * Exports one report page as spreadsheet-safe CSV with a separate continuation cursor.
   * @param key Form key. @param version Revision. @param page Pagination settings.
   * @returns CSV text and nextCursor for the response header.
   * @throws The same authorization-independent domain errors as report().
   */
  async csv(key: string, version: number, page: PageDto) {
    const report = await this.report(key, version, page);
    return {
      csv:
        [
          report.columns.map(csvCell).join(','),
          ...report.data.map((row) =>
            report.columns.map((column) => csvCell(row[column])).join(','),
          ),
        ].join('\r\n') + '\r\n',
      nextCursor: report.nextCursor,
    };
  }

  /**
   * Locks the stable form row, serializing schema changes, closure, and idempotent writes.
   * @param tx Current transaction. @param key Form key.
   * @returns Form UUID. @throws NotFoundException when the form does not exist.
   */
  private async lockForm(
    tx: Prisma.TransactionClient,
    key: string,
  ): Promise<string> {
    const forms = await tx.$queryRaw<
      { id: string }[]
    >`SELECT id FROM "forms"."Form" WHERE key = ${key} FOR UPDATE`;
    if (!forms[0]) throw new NotFoundException('Form not found.');
    return forms[0].id;
  }

  /**
   * Reads a fully ordered definition for a pinned revision.
   * @param tx Prisma client/transaction. @param key Form key. @param version Revision number.
   * @returns Definition and options. @throws BadRequestException for invalid identifiers; NotFoundException for unknown revisions.
   */
  private async findVersion(
    tx: Prisma.TransactionClient,
    key: string,
    version: number,
  ): Promise<Definition> {
    reportViewName(key, version);
    const definition = await tx.formVersion.findFirst({
      where: { form: { key }, version },
      include: definitionInclude,
    });
    if (!definition) throw new NotFoundException('Form version not found.');
    return definition;
  }

  /**
   * Adds lifecycle and audit metadata to a public definition for trusted editors.
   * @param definition Stored revision. @returns Administration response. @throws No errors for stored definitions.
   */
  private adminDefinition(definition: Definition) {
    return {
      ...publicDefinition(definition),
      status: definition.status,
      createdBy: definition.createdBy,
      publishedBy: definition.publishedBy,
      retiredBy: definition.retiredBy,
      createdAt: definition.createdAt,
      publishedAt: definition.publishedAt,
      retiredAt: definition.retiredAt,
      reportingView: definition.publishedAt
        ? reportViewName(definition.form.key, definition.version)
        : null,
    };
  }

  /**
   * Maps one validated value into exactly one database scalar column or relational choice set.
   * @param tx Transaction. @param submissionId Envelope UUID. @param versionId Revision UUID. @param answer Validated field/value.
   * @returns Completion. @throws Prisma errors on constraint failures, rolling back the complete submission.
   */
  private async writeAnswer(
    tx: Prisma.TransactionClient,
    submissionId: string,
    versionId: string,
    { field, value }: ValidatedAnswer,
  ): Promise<void> {
    const data: Prisma.AnswerUncheckedCreateInput = {
      id: randomUUID(),
      submissionId,
      versionId,
      fieldId: field.id,
      type: field.type,
    };
    switch (field.type) {
      case FieldType.TEXT:
      case FieldType.TEXTAREA:
      case FieldType.EMAIL:
        data.textValue = value as string;
        break;
      case FieldType.INTEGER:
        data.integerValue = value as number;
        break;
      case FieldType.DECIMAL:
        data.decimalValue = value as string;
        break;
      case FieldType.BOOLEAN:
        data.booleanValue = value as boolean;
        break;
      case FieldType.DATE:
        data.dateValue = new Date(`${value as string}T00:00:00.000Z`);
        break;
      case FieldType.SINGLE_SELECT:
        data.optionId = field.options.find((o) => o.key === value)!.id;
        break;
      case FieldType.MULTI_SELECT:
        break;
    }
    await tx.answer.create({ data });
    if (field.type === FieldType.MULTI_SELECT) {
      await tx.answerSelection.createMany({
        data: (value as string[]).map((key) => ({
          answerId: data.id!,
          fieldId: field.id,
          versionId,
          type: FieldType.MULTI_SELECT,
          optionId: field.options.find((o) => o.key === key)!.id,
        })),
      });
    }
  }
}

/**
 * Returns the allowlisted API contract used by CMS blocks and frontend renderers.
 * @param definition Stored revision. @returns Named schema without private audit or storage IDs.
 * @throws No errors for database-valid definitions.
 */
function publicDefinition(definition: Definition) {
  return {
    key: definition.form.key,
    version: definition.version,
    title: definition.title,
    description: definition.description,
    successMessage: definition.successMessage,
    access: definition.access,
    fields: definition.fields.map((f) => ({
      key: f.key,
      label: f.label,
      helpText: f.helpText,
      type: f.type,
      required: f.required,
      maxLength: f.maxLength,
      minValue: f.minValue?.toFixed() ?? null,
      maxValue: f.maxValue?.toFixed() ?? null,
      options: f.options.map((o) => ({ key: o.key, label: o.label })),
    })),
  };
}

/**
 * Hashes a canonical object for definition and request replay protection.
 * @param value Object with deterministic property/array order. @returns SHA-256 hex digest.
 * @throws TypeError if a non-JSON-serializable value is passed; callers supply validated primitives.
 */
function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
