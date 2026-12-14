import { join, resolve } from 'path';
import { existsSync } from 'fs';
import { sanitizePath, log, handleAndLogError } from '@contentstack/cli-utilities';
import {
  PersonalizationAdapter,
  fsUtil,
  lookUpAudiences,
  lookUpEvents,
  remapTarget,
  targetFromAudiences,
  audiencesFromTarget,
  AudienceDefinition,
  RemapContext,
} from '../utils';
import {
  APIConfig,
  ImportConfig,
  ExperienceStruct,
  CreateExperienceInput,
  CreateExperienceVersionInput,
} from '../types';
import { PROCESS_NAMES, MODULE_CONTEXTS } from '../utils/constants';

export default class Experiences extends PersonalizationAdapter<ImportConfig> {
  private createdCTs: string[];
  private mapperDirPath: string;
  private cmsVariantPath: string;
  private cTsSuccessPath: string;
  private failedCmsExpPath: string;
  private expMapperDirPath: string;
  private eventsMapperPath: string;
  private experiencesPath: string;
  private experiencesDirPath: string;
  private audiencesMapperPath: string;
  private cmsVariantGroupPath: string;
  private experienceVariantsIdsPath: string;
  private variantUidMapperFilePath: string;
  private expThresholdTimer: number;
  private maxValidateRetry: number;
  private experiencesUidMapperPath: string;
  private experienceCTsPath: string;
  private expCheckIntervalDuration: number;
  private cmsVariants: Record<string, Record<string, string>>;
  private cmsVariantGroups: Record<string, unknown>;
  private experiencesUidMapper: Record<string, string>;
  private pendingVariantAndVariantGrpForExperience: string[];
  private audiencesUid: Record<string, string>;
  private eventsUid: Record<string, string>;
  private personalizeConfig: ImportConfig['modules']['personalize'];
  private audienceConfig: ImportConfig['modules']['personalize']['audiences'];
  private experienceConfig: ImportConfig['modules']['personalize']['experiences'];
  private experiences: ExperienceStruct[];
  /** old experience uid → { old variant shortUid → new shortUid }, built from each version write (TRD section 8) */
  private shortUidMap: Record<string, Record<string, string>>;
  private remapContext: RemapContext;
  private importReport: Record<string, { experience: string; status: string; notes: string[] }>;
  private importReportPath: string;

  constructor(public readonly config: ImportConfig) {
    const conf: APIConfig = {
      config,
      baseURL: config.modules.personalize.baseURL[config.region.name],
      headers: { 'X-Project-Uid': config.modules.personalize.project_id },
      cmaConfig: {
        baseURL: config.region.cma + `/v3`,
        headers: {
          api_key: config.apiKey,
          ...(config.branchName ? { branch: config.branchName } : {}),
        },
      },
    };
    super(Object.assign(config, conf));

    this.personalizeConfig = this.config.modules.personalize;
    this.experiencesDirPath = resolve(
      sanitizePath(this.config.contentDir),
      sanitizePath(this.personalizeConfig.dirName),
      sanitizePath(this.personalizeConfig.experiences.dirName),
    );
    this.experiencesPath = join(
      sanitizePath(this.experiencesDirPath),
      sanitizePath(this.personalizeConfig.experiences.fileName),
    );
    this.experienceConfig = this.personalizeConfig.experiences;
    this.audienceConfig = this.personalizeConfig.audiences;
    this.mapperDirPath = resolve(
      sanitizePath(this.config.backupDir),
      'mapper',
      sanitizePath(this.personalizeConfig.dirName),
    );
    this.expMapperDirPath = resolve(sanitizePath(this.mapperDirPath), sanitizePath(this.experienceConfig.dirName));
    this.experiencesUidMapperPath = resolve(sanitizePath(this.expMapperDirPath), 'uid-mapping.json');
    this.cmsVariantGroupPath = resolve(sanitizePath(this.expMapperDirPath), 'cms-variant-groups.json');
    this.cmsVariantPath = resolve(sanitizePath(this.expMapperDirPath), 'cms-variants.json');
    this.audiencesMapperPath = resolve(
      sanitizePath(this.mapperDirPath),
      sanitizePath(this.audienceConfig.dirName),
      'uid-mapping.json',
    );
    this.eventsMapperPath = resolve(sanitizePath(this.mapperDirPath), 'events', 'uid-mapping.json');
    this.failedCmsExpPath = resolve(sanitizePath(this.expMapperDirPath), 'failed-cms-experience.json');
    this.failedCmsExpPath = resolve(sanitizePath(this.expMapperDirPath), 'failed-cms-experience.json');
    this.experienceCTsPath = resolve(sanitizePath(this.experiencesDirPath), 'experiences-content-types.json');
    this.experienceVariantsIdsPath = resolve(
      sanitizePath(this.config.contentDir),
      sanitizePath(this.personalizeConfig.dirName),
      sanitizePath(this.experienceConfig.dirName),
      'experiences-variants-ids.json',
    );
    this.variantUidMapperFilePath = resolve(sanitizePath(this.expMapperDirPath), 'variants-uid-mapping.json');
    this.experiencesUidMapper = {};
    this.cmsVariantGroups = {};
    this.cmsVariants = {};
    this.expThresholdTimer = this.experienceConfig?.thresholdTimer ?? 30000;
    this.expCheckIntervalDuration = this.experienceConfig?.checkIntervalDuration ?? 5000;
    this.maxValidateRetry = Math.round(this.expThresholdTimer / this.expCheckIntervalDuration);
    this.pendingVariantAndVariantGrpForExperience = [];
    this.cTsSuccessPath = resolve(sanitizePath(this.config.backupDir), 'mapper', 'content_types', 'success.json');
    this.createdCTs = [];
    this.audiencesUid = (fsUtil.readFile(this.audiencesMapperPath, true) as Record<string, string>) || {};
    this.eventsUid = (fsUtil.readFile(this.eventsMapperPath, true) as Record<string, string>) || {};
    this.config.context.module = MODULE_CONTEXTS.EXPERIENCES;
    this.experiences = [];
    this.shortUidMap = {};
    this.importReport = {};
    this.importReportPath = resolve(sanitizePath(this.expMapperDirPath), 'import-report.json');

    // Inputs for the V2 target remapper: new attribute uids, and the exported audiences, whose rules are
    // copied into targets because a V2 project can't hold audiences (TRD sections 4 and 5).
    const attributesMapperPath = resolve(
      sanitizePath(this.mapperDirPath),
      sanitizePath(this.personalizeConfig.attributes?.dirName ?? 'attributes'),
      'uid-mapping.json',
    );
    const audiencesPath = resolve(
      sanitizePath(this.config.contentDir),
      sanitizePath(this.personalizeConfig.dirName),
      sanitizePath(this.audienceConfig?.dirName ?? 'audiences'),
      sanitizePath(this.audienceConfig?.fileName ?? 'audiences.json'),
    );
    const exportedAudiences = (existsSync(audiencesPath) ? fsUtil.readFile(audiencesPath, true) : []) as AudienceDefinition[];
    this.remapContext = {
      attributeMap: (fsUtil.readFile(attributesMapperPath, true) as Record<string, string>) || {},
      audienceDefs: Object.fromEntries((exportedAudiences || []).map((audience) => [audience.uid, audience])),
    };
  }

  private dryRun = false;

  private note(oldExperienceUid: string, name: string, line: string) {
    if (this.dryRun) return;
    const entry = (this.importReport[oldExperienceUid] ??= { experience: name, status: 'created', notes: [] });
    entry.notes.push(line);
    log.warn(`Experience '${name}': ${line}`, this.config.context);
  }

  /** Body for POST /experiences. On V2, only the fields the API takes (TRD section 3, D-07). */
  private buildExperienceCreateBody(experience: Record<string, any>): CreateExperienceInput {
    if (this.getApiVersion() !== '2') {
      let body: CreateExperienceInput = lookUpAudiences(experience as CreateExperienceInput, this.audiencesUid);
      body = lookUpEvents(body, this.eventsUid);
      return body;
    }
    const { name, description, __type, tags } = experience;
    return { name, description, __type, ...(tags ? { tags } : {}) } as CreateExperienceInput;
  }

  /**
   * The function asynchronously imports experiences from a JSON file and creates them in the system.
   */
  async import() {
    try {
      log.debug('Starting experiences import...', this.config.context);

      const [canImport, experiencesCount] = await this.analyzeExperiences();
      if (!canImport) {
        log.info('No experiences found to import', this.config.context);
        // Still need to mark as complete for parent progress
        if (this.parentProgressManager) {
          this.parentProgressManager.tick(true, 'experiences module (no data)', null, PROCESS_NAMES.EXPERIENCES);
        }
        return;
      }

      // If we have a parent progress manager, use it as a sub-module
      // Otherwise create our own simple progress manager
      let progress;
      if (this.parentProgressManager) {
        progress = this.parentProgressManager;
        log.debug('Using parent progress manager for experiences import', this.config.context);
        this.parentProgressManager.updateProcessTotal(PROCESS_NAMES.EXPERIENCES, experiencesCount);
      } else {
        progress = this.createSimpleProgress(PROCESS_NAMES.EXPERIENCES, experiencesCount);
        log.debug('Created standalone progress manager for experiences import', this.config.context);
      }

      await this.init();
      await fsUtil.makeDirectory(this.expMapperDirPath);
      log.debug(`Created mapper directory: ${this.expMapperDirPath}`, this.config.context);

      log.info(`Processing ${experiencesCount} experiences for import`, this.config.context);

      const experienceUidsWithVariants = new Set<string>();

      for (const experience of this.experiences) {
        const { uid, ...restExperienceData } = experience;
        log.debug(`Processing experience: ${uid}`, this.config.context);

        // Don't create an experience none of whose versions can be written: the server would leave an
        // empty DRAFT behind (TRD quick release: "never written as an empty draft").
        const skipReason = this.whyNoVersionCanBeWritten(uid, experience.name || uid);
        if (skipReason) {
          this.importReport[uid] = { experience: experience.name || uid, status: 'skipped', notes: [skipReason] };
          log.warn(`Experience '${experience.name || uid}' skipped: ${skipReason}`, this.config.context);
          this.updateProgress(true, `experience: ${experience.name || uid} (skipped)`, undefined, PROCESS_NAMES.EXPERIENCES);
          continue;
        }

        const experienceReqObj: CreateExperienceInput = this.buildExperienceCreateBody(restExperienceData);

        try {
          const expRes = (await this.createExperience(experienceReqObj)) as ExperienceStruct;
          //map old experience uid to new experience uid
          this.experiencesUidMapper[uid] = expRes?.uid ?? '';
          log.debug(`Created experience: ${uid} -> ${expRes?.uid}`, this.config.context);

          try {
            // import versions of experience
            if (await this.importExperienceVersions(expRes, uid)) {
              experienceUidsWithVariants.add(expRes.uid);
            }
          } catch (error) {
            handleAndLogError(error, this.config.context, `Failed to import experience versions for ${expRes.uid}`);
          }

          this.updateProgress(true, `experience: ${experience.name || uid}`, undefined, PROCESS_NAMES.EXPERIENCES);
          log.debug(`Successfully processed experience: ${uid}`, this.config.context);
        } catch (error) {
          this.updateProgress(
            false,
            `experience: ${experience.name || uid}`,
            (error as any)?.message,
            PROCESS_NAMES.EXPERIENCES,
          );
          handleAndLogError(error, this.config.context, `Failed to create experience: ${uid}`);
        }
      }

      fsUtil.writeFile(this.experiencesUidMapperPath, this.experiencesUidMapper);
      fsUtil.writeFile(resolve(sanitizePath(this.expMapperDirPath), 'variant-short-uid-mapping.json'), this.shortUidMap);
      fsUtil.writeFile(this.importReportPath, this.importReport);
      const notesCount = Object.values(this.importReport).reduce((total, entry) => total + entry.notes.length, 0);
      if (notesCount) {
        log.warn(
          `Personalize: ${notesCount} change(s) to targeting or versions during import. Details: ${this.importReportPath}`,
          this.config.context,
        );
      }
      log.success('Experiences created successfully', this.config.context);

      log.info('Validating variant and variant group creation', this.config.context);
      this.pendingVariantAndVariantGrpForExperience = Array.from(experienceUidsWithVariants);
      const jobRes = await this.validateVariantGroupAndVariantsCreated();
      fsUtil.writeFile(this.cmsVariantPath, this.cmsVariants);
      fsUtil.writeFile(this.cmsVariantGroupPath, this.cmsVariantGroups);

      if (jobRes) {
        log.success('Variant and variant groups created successfully', this.config.context);
      } else {
        log.error('Failed to create variants and variant groups', this.config.context);
        this.personalizeConfig.importData = false;
      }

      if (this.personalizeConfig.importData) {
        log.info('Attaching content types to experiences', this.config.context);
        await this.attachCTsInExperience();
        log.success('Content types attached to experiences successfully', this.config.context);
      }

      await this.createVariantIdMapper();

      // Only complete progress if we own the progress manager (no parent)
      if (!this.parentProgressManager) {
        this.completeProgress(true);
      }

      log.success(
        `Experiences imported successfully! Total experiences: ${experiencesCount} - personalization enabled`,
        this.config.context,
      );
    } catch (error) {
      if (!this.parentProgressManager) {
        this.completeProgress(false, (error as any)?.message || 'Experiences import failed');
      }
      handleAndLogError(error, this.config.context);
      throw error;
    }
  }

  private async analyzeExperiences(): Promise<[boolean, number]> {
    return this.withLoadingSpinner('EXPERIENCES: Analyzing import data...', async () => {
      log.debug(`Checking for experiences file: ${this.experiencesPath}`, this.config.context);

      if (!existsSync(this.experiencesPath)) {
        log.warn(`Experiences file not found: ${this.experiencesPath}`, this.config.context);
        return [false, 0];
      }

      this.experiences = fsUtil.readFile(this.experiencesPath, true) as ExperienceStruct[];
      const experiencesCount = this.experiences?.length || 0;

      if (experiencesCount < 1) {
        log.warn('No experiences found in file', this.config.context);
        return [false, 0];
      }

      log.debug(`Found ${experiencesCount} experiences to import`, this.config.context);
      return [true, experiencesCount];
    });
  }

  /**
   * Imports the versions of one experience (TRD sections 4–8).
   * Write order: the live version (ACTIVE, or PAUSED = activate then pause) into the empty DRAFT the
   * server made, then the DRAFT. Each write's response gives the new shortUid of every variant, in the
   * order sent; that map is used for the DRAFT and for entry variants.
   * @returns true when at least one version was written
   */
  async importExperienceVersions(experience: ExperienceStruct, oldExperienceUid: string) {
    log.debug(`Importing versions for experience: ${oldExperienceUid}`, this.config.context);

    const versionsPath = resolve(
      sanitizePath(this.experiencesDirPath),
      'versions',
      `${sanitizePath(oldExperienceUid)}.json`,
    );

    if (!existsSync(versionsPath)) {
      log.debug(`No versions file found for experience: ${oldExperienceUid}`, this.config.context);
      return false;
    }

    const versions = (fsUtil.readFile(versionsPath, true) as any[]) || [];
    log.debug(`Found ${versions.length} versions for experience: ${oldExperienceUid}`, this.config.context);

    const name = experience.name || oldExperienceUid;
    const live = versions.find((v) => v?.status === 'ACTIVE') || versions.find((v) => v?.status === 'PAUSED');
    const draft = versions.find((v) => v?.status === 'DRAFT');
    const map: Record<string, string> = (this.shortUidMap[oldExperienceUid] = {});
    let latestVersionUsed = false;
    let written = false;

    const remember = (sent: string[], response: any) => {
      const newVariants = response?.variants || [];
      sent.forEach((oldShortUid, index) => {
        const newShortUid = newVariants[index]?.shortUid;
        if (oldShortUid !== undefined && newShortUid !== undefined && map[oldShortUid] === undefined) {
          map[oldShortUid] = String(newShortUid);
        }
      });
    };

    if (live) {
      const built = this.buildVersionBody(live, oldExperienceUid, name);
      if (built) {
        const { body, sent } = built;
        body.status = 'ACTIVE';
        const response: any = await this.updateExperienceVersion(experience.uid, experience.latestVersion, body);
        remember(sent, response);
        latestVersionUsed = true;
        written = true;
        if (live.status === 'PAUSED') {
          // D-19: a version can only be paused once active. Send the response back as it is, status PAUSED.
          const { uid: _uid, ...echo } = response || {};
          await this.updateExperienceVersion(
            experience.uid,
            experience.latestVersion,
            { ...echo, status: 'PAUSED' } as any,
            { keepShortUid: true },
          );
        }
      }
    }

    if (draft) {
      const built = this.buildVersionBody(draft, oldExperienceUid, name, latestVersionUsed ? map : undefined);
      if (built) {
        const { body, sent } = built;
        body.status = 'DRAFT';
        const response: any = latestVersionUsed
          ? await this.createExperienceVersion(experience.uid, body)
          : await this.updateExperienceVersion(experience.uid, experience.latestVersion, body);
        remember(sent, response);
        written = true;
      }
    }

    if (!written && (live || draft)) {
      const entry = (this.importReport[oldExperienceUid] ??= { experience: name, status: 'created', notes: [] });
      entry.status = 'created without versions';
    }
    return written;
  }

  /**
   * Dry run of the version bodies. Returns the reason when the experience has versions but none of them
   * can be written; undefined when at least one can, or when it has no versions file (today's behaviour).
   */
  private whyNoVersionCanBeWritten(oldExperienceUid: string, name: string): string | undefined {
    const versionsPath = resolve(sanitizePath(this.experiencesDirPath), 'versions', `${sanitizePath(oldExperienceUid)}.json`);
    if (!existsSync(versionsPath)) return undefined;
    const versions = ((fsUtil.readFile(versionsPath, true) as any[]) || []).filter((v) => ['ACTIVE', 'PAUSED', 'DRAFT'].includes(v?.status));
    if (!versions.length) return undefined;
    this.dryRun = true;
    try {
      const anyWritable = versions.some((version) => this.buildVersionBody(version, oldExperienceUid, name));
      if (anyWritable) return undefined;
    } finally {
      this.dryRun = false;
    }
    return this.getApiVersion() === '1' && versions.some((v) => JSON.stringify(v).includes('"target"'))
      ? "it uses Personalize V2 rules and this organization doesn't have Personalize V2; re-import after V2 is enabled"
      : 'no version has targeting left after the import changes';
  }

  /**
   * Builds the body of one version write for the project's API version, or returns undefined when the
   * version can't be written (it is reported).
   * @param newShortUids for a DRAFT written after the live version: old shortUid → new shortUid, so the
   *   DRAFT keeps sharing the live version's variants (TRD section 6)
   */
  private buildVersionBody(
    version: Record<string, any>,
    oldExperienceUid: string,
    name: string,
    newShortUids?: Record<string, string>,
  ): { body: CreateExperienceVersionInput; sent: string[] } | undefined {
    const label = `${version.status} version`;
    const source = JSON.parse(JSON.stringify(version));
    const result = this.getApiVersion() === '2'
      ? this.buildV2VersionBody(source, oldExperienceUid, name, label)
      : this.buildV1VersionBody(source, oldExperienceUid, name, label);
    if (!result) return undefined;
    const { body, sent } = result;

    if (!body.variants?.length) {
      this.note(oldExperienceUid, name, `${label} skipped: no variant has targeting left after the import changes`);
      return undefined;
    }

    // shortUids: only a DRAFT written next to the live version sends them, and only the new ones.
    body.variants = body.variants.map((variant: any, index: number) => {
      const { shortUid, ...rest } = variant;
      const mapped = newShortUids?.[sent[index]];
      return mapped !== undefined ? { ...rest, shortUid: mapped } : rest;
    }) as any;
    return { body, sent };
  }

  /** V2 project: every target is a rule tree, remapped for the new project (TRD sections 4 and 5). */
  private buildV2VersionBody(version: Record<string, any>, oldExperienceUid: string, name: string, label: string) {
    const body: Record<string, any> = { status: version.status, variants: [] };
    if (version.variantSplit) body.variantSplit = version.variantSplit;
    if (version.metrics) body.metrics = lookUpEvents({ metrics: version.metrics } as any, this.eventsUid).metrics;
    const sent: string[] = [];

    for (const variant of version.variants || []) {
      const out: Record<string, any> = { __type: variant.__type, name: variant.name };
      if (variant.trafficDistribution !== undefined) out.trafficDistribution = variant.trafficDistribution;
      if (variant.shortUid !== undefined) out.shortUid = variant.shortUid;

      if (variant.__type === 'SegmentedVariant') {
        const where = `${label}, variant "${variant.name}"`;
        if (variant.lyticsAudiences?.length) {
          this.note(oldExperienceUid, name, `${where}: ${variant.lyticsAudiences.length} Lytics audience(s) dropped (Lytics rules can't be carried)`);
        }
        const target = variant.target ?? targetFromAudiences(variant.audiences, variant.audienceCombinationType);
        if (!target) {
          this.note(
            oldExperienceUid,
            name,
            variant._targetOmitted
              ? `${where} dropped: its rules were not in the export (exported without Personalize V2)`
              : `${where} dropped: it has no targeting`,
          );
          continue;
        }
        const remapped = remapTarget(target, this.remapContext);
        remapped.report.forEach((line) => this.note(oldExperienceUid, name, `${where}: ${line}`));
        if (!remapped.target) {
          this.note(oldExperienceUid, name, `${where} dropped`);
          continue;
        }
        out.target = remapped.target;
      }
      body.variants.push(out);
      sent.push(String(variant.shortUid ?? ''));
    }

    // A/B test targeting: `targeting.target` (V2) or `targeting.audience` (old export).
    const targeting = version.targeting;
    if (targeting && (targeting.target || targeting.audience?.audiences?.length)) {
      const target = targeting.target ?? targetFromAudiences(targeting.audience.audiences, targeting.audience.audienceCombinationType);
      const remapped = remapTarget(target, this.remapContext);
      remapped.report.forEach((line) => this.note(oldExperienceUid, name, `${label}, A/B targeting: ${line}`));
      if (remapped.target) {
        body.targeting = { target: remapped.target };
      } else {
        this.note(oldExperienceUid, name, `${label}: A/B test imported without targeting (all visitors)`);
      }
    }

    return { body: body as CreateExperienceVersionInput, sent };
  }

  /**
   * V1 project: today's audience path. A version holding V2 targets is converted back when its targets
   * are plain audience references; otherwise V1 can't express it and the version is skipped (TRD section 7).
   */
  private buildV1VersionBody(version: Record<string, any>, oldExperienceUid: string, name: string, label: string) {
    let inlineRules = false;
    for (const variant of version.variants || []) {
      if (variant.target) {
        const audiences = audiencesFromTarget(variant.target);
        if (!audiences) inlineRules = true;
        else Object.assign(variant, audiences);
        delete variant.target;
      }
    }
    if (version.targeting?.target) {
      const audiences = audiencesFromTarget(version.targeting.target);
      if (!audiences) inlineRules = true;
      else version.targeting = { audience: audiences };
    }
    if (inlineRules) {
      this.note(
        oldExperienceUid,
        name,
        `${label} skipped: it uses Personalize V2 rules and this organization doesn't have Personalize V2; re-import after V2 is enabled`,
      );
      return undefined;
    }

    const sentBefore = (version.variants || []).map((variant: any) => String(variant.shortUid));
    let body = lookUpAudiences(version as CreateExperienceInput, this.audiencesUid) as any;
    body = lookUpEvents(body, this.eventsUid);
    // lookUpAudiences removes variants left with no audience; keep the shortUid list in step.
    const kept = new Set((body.variants || []).map((variant: any) => String(variant.shortUid)));
    sentBefore
      .filter((shortUid: string) => !kept.has(shortUid))
      .forEach((shortUid: string) => this.note(oldExperienceUid, name, `${label}: variant ${shortUid} dropped (its audiences were not created)`));
    const sent = (body.variants || []).map((variant: any) => String(variant.shortUid));
    return { body: body as CreateExperienceVersionInput, sent };
  }

  /**
   * function to validate if all variant groups and variants have been created using personalize background job
   * store the variant groups data in mapper/personalize/experiences/cms-variant-groups.json and the variants data
   * in mapper/personalize/experiences/cms-variants.json. If not, invoke validateVariantGroupAndVariantsCreated after some delay.
   * @param retryCount Counter to track the number of times the function has been called
   * @returns
   */
  async validateVariantGroupAndVariantsCreated(retryCount = 0): Promise<any> {
    log.debug(
      `Validating variant groups and variants creation - attempt ${retryCount + 1}/${this.maxValidateRetry}`,
      this.config.context,
    );

    try {
      const promises = this.pendingVariantAndVariantGrpForExperience.map(async (expUid) => {
        log.debug(`Checking experience: ${expUid}`, this.config.context);
        const expRes = await this.getExperience(expUid);
        const variants = expRes?._cms?.variants ?? {};
        if (expRes?._cms && expRes?._cms?.variantGroup && Object.keys(variants).length > 0) {
          log.debug(`Found variants and variant group for experience: ${expUid}`, this.config.context);
          this.cmsVariants[expUid] = expRes._cms?.variants ?? {};
          this.cmsVariantGroups[expUid] = expRes._cms?.variantGroup ?? {};
          return expUid; // Return the expUid for filtering later
        } else {
          log.debug(`Variants/variant group not ready for experience: ${expUid}`, this.config.context);
        }
      });

      await Promise.all(promises);
      retryCount++;

      if (this.pendingVariantAndVariantGrpForExperience?.length) {
        if (retryCount !== this.maxValidateRetry) {
          log.debug(`Waiting ${this.expCheckIntervalDuration}ms before retry`, this.config.context);
          await this.delay(this.expCheckIntervalDuration);
          // Filter out the processed elements
          this.pendingVariantAndVariantGrpForExperience = this.pendingVariantAndVariantGrpForExperience.filter(
            (uid) => !this.cmsVariants[uid],
          );
          return this.validateVariantGroupAndVariantsCreated(retryCount);
        } else {
          log.error('Personalize job failed to create variants and variant groups', this.config.context);
          log.error(
            `Failed experiences: ${this.pendingVariantAndVariantGrpForExperience.join(', ')}`,
            this.config.context,
          );
          fsUtil.writeFile(this.failedCmsExpPath, this.pendingVariantAndVariantGrpForExperience);
          return false;
        }
      } else {
        log.debug('All variant groups and variants created successfully', this.config.context);
        return true;
      }
    } catch (error) {
      handleAndLogError(error, this.config.context);
      throw error;
    }
  }

  async attachCTsInExperience() {
    log.debug('Attaching content types to experiences', this.config.context);

    try {
      // Read the created content types from the file
      this.createdCTs = fsUtil.readFile(this.cTsSuccessPath, true) as any;
      if (!this.createdCTs) {
        log.debug('No Content types created, skipping following process', this.config.context);
        return;
      }

      log.debug(`Found ${this.createdCTs.length} created content types`, this.config.context);
      const experienceCTsMap = fsUtil.readFile(this.experienceCTsPath, true) as Record<string, string[]>;

      return await Promise.allSettled(
        Object.entries(this.experiencesUidMapper).map(async ([oldExpUid, newExpUid]) => {
          if (experienceCTsMap[oldExpUid]?.length) {
            log.debug(`Processing content types for experience: ${oldExpUid} -> ${newExpUid}`, this.config.context);

            // Filter content types that were created
            const updatedContentTypes = experienceCTsMap[oldExpUid].filter(
              (ct: any) => this.createdCTs.includes(ct?.uid) && ct.status === 'linked',
            );

            if (updatedContentTypes?.length) {
              log.debug(
                `Attaching ${updatedContentTypes.length} content types to experience: ${newExpUid}`,
                this.config.context,
              );
              const { variant_groups: [variantGroup] = [] } =
                (await this.getVariantGroup({ experienceUid: newExpUid })) || {};
              if (!variantGroup) {
                log.warn(`No variant group found for experience: ${newExpUid} — skipping CT attachment`, this.config.context);
                return;
              }
              variantGroup.content_types = updatedContentTypes;
              // Update content types detail in the new experience asynchronously
              return await this.updateVariantGroup(variantGroup);
            } else {
              log.debug(`No valid content types found for experience: ${newExpUid}`, this.config.context);
            }
          } else {
            log.debug(`No content types mapped for experience: ${oldExpUid}`, this.config.context);
          }
        }),
      );
    } catch (error) {
      handleAndLogError(error, this.config.context, 'Failed to attach content type with experience');
    }
  }

  async createVariantIdMapper() {
    log.debug('Creating variant ID mapper', this.config.context);

    try {
      const experienceVariantIds: any = fsUtil.readFile(this.experienceVariantsIdsPath, true) || [];
      log.debug(`Found ${experienceVariantIds.length} experience variant IDs to process`, this.config.context);

      const variantUIDMapper: Record<string, string> = {};
      for (let experienceVariantId of experienceVariantIds) {
        const [experienceId, variantShortId, oldVariantId] = experienceVariantId.split('-');
        const experienceMap = this.shortUidMap[experienceId];
        // The API numbers variants again (0, 1, 2…) in the order they are written, so the old number
        // only means something through the map built from the write responses.
        const newShortId = experienceMap ? experienceMap[variantShortId] : variantShortId;
        if (newShortId === undefined) {
          log.warn(
            `Variant ${variantShortId} of experience ${experienceId} was not imported; its entry variants are skipped`,
            this.config.context,
          );
          continue;
        }
        const latestVariantId = this.cmsVariants[this.experiencesUidMapper[experienceId]]?.[newShortId];
        if (latestVariantId) {
          variantUIDMapper[oldVariantId] = latestVariantId;
          log.debug(`Mapped variant ID: ${oldVariantId} -> ${latestVariantId}`, this.config.context);
        } else {
          log.warn(`Could not find variant ID mapping for: ${experienceVariantId}`, this.config.context);
        }
      }

      log.debug(`Created ${Object.keys(variantUIDMapper).length} variant ID mappings`, this.config.context);
      fsUtil.writeFile(this.variantUidMapperFilePath, variantUIDMapper);
      log.debug(`Variant ID mapper saved to: ${this.variantUidMapperFilePath}`, this.config.context);
    } catch (error) {
      handleAndLogError(error, this.config.context, 'Failed to create variant ID mapper');
      throw error;
    }
  }
}
