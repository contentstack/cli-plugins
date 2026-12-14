import { AdapterHelper } from './adapter-helper';
import { HttpClient, authenticationHandler, log, CLIProgressManager, configHandler } from '@contentstack/cli-utilities';

import {
  ProjectStruct,
  Personalization,
  GetProjectsParams,
  CreateProjectInput,
  CreateAttributeInput,
  APIConfig,
  GetVariantGroupInput,
  EventStruct,
  AudienceStruct,
  AttributeStruct,
  CreateAudienceInput,
  CreateEventInput,
  CreateExperienceInput,
  ExperienceStruct,
  UpdateExperienceInput,
  CMSExperienceStruct,
  VariantAPIRes,
  APIResponse,
  VariantGroupStruct,
  VariantGroup,
  CreateExperienceVersionInput,
  ExportConfig,
} from '../types';
import { toPersonalizeAPIError } from './error-helper';

export type PersonalizeApiVersion = '1' | '2';

/** Header that selects the Personalize V2 (inline targeting) API. */
export const PERSONALIZE_V2_HEADER = 'x-cs-api-version';

export class PersonalizationAdapter<T> extends AdapterHelper<T, HttpClient> implements Personalization<T> {
  public exportConfig?: ExportConfig; // Add exportConfig property to access context
  protected progressManager: CLIProgressManager | null = null;
  protected parentProgressManager: CLIProgressManager | null = null; // Add parent progress manager
  protected currentModuleName: string = '';
  protected cachedData: any[] | null = null; // Add cached data property

  constructor(options: APIConfig) {
    super(options);
    log.debug('PersonalizationAdapter initialized', this.exportConfig?.context);
  }

  /**
   * Set parent progress manager for sub-module integration
   */
  public setParentProgressManager(parentProgress: CLIProgressManager): void {
    this.parentProgressManager = parentProgress;
  }

  /**
   * Set cached data to avoid redundant API calls
   */
  public setCachedData(data: any[]): void {
    this.cachedData = data;
    log.debug(`Cached data set with ${data?.length || 0} items`, this.exportConfig?.context);
  }

  /**
   * Create simple progress manager for single process tracking
   */
  protected createSimpleProgress(moduleName: string, total?: number): CLIProgressManager {
    this.currentModuleName = moduleName;

    // If we have a parent progress manager, use it instead of creating a new one
    if (this.parentProgressManager) {
      this.progressManager = this.parentProgressManager;
      return this.progressManager;
    }

    const logConfig = configHandler.get('log') || {};
    const showConsoleLogs = logConfig.showConsoleLogs ?? false;
    this.progressManager = CLIProgressManager.createSimple(moduleName, total, showConsoleLogs);
    return this.progressManager;
  }

  /**
   * Create nested progress manager for multi-process tracking
   */
  protected createNestedProgress(moduleName: string): CLIProgressManager {
    this.currentModuleName = moduleName;

    // If we have a parent progress manager, use it instead of creating a new one
    if (this.parentProgressManager) {
      this.progressManager = this.parentProgressManager;
      return this.progressManager;
    }

    const logConfig = configHandler.get('log') || {};
    const showConsoleLogs = logConfig.showConsoleLogs ?? false;
    this.progressManager = CLIProgressManager.createNested(moduleName, showConsoleLogs);
    return this.progressManager;
  }

  /**
   * Complete progress manager
   */
  protected completeProgress(success: boolean = true, error?: string): void {
    // Only complete progress if we own the progress manager (no parent)
    if (!this.parentProgressManager) {
      this.progressManager?.complete(success, error);
    }
    this.progressManager = null;
  }

  /**
   * Execute action with loading spinner for initial setup tasks
   */
  protected async withLoadingSpinner<T>(message: string, action: () => Promise<T>): Promise<T> {
    const logConfig = configHandler.get('log') || {};
    const showConsoleLogs = logConfig.showConsoleLogs ?? false;

    if (showConsoleLogs) {
      // If console logs are enabled, don't show spinner, just execute the action
      return await action();
    }
    return await CLIProgressManager.withLoadingSpinner(message, action);
  }

  /**
   * Update progress for a specific item
   */
  protected updateProgress(success: boolean, itemName: string, error?: string, processName?: string): void {
    if (this.parentProgressManager) {
      this.parentProgressManager.tick(success, itemName, error, processName);
    } else if (this.progressManager) {
      this.progressManager.tick(success, itemName, error, processName);
    }
  }

  static printFinalSummary(): void {
    CLIProgressManager.printGlobalSummary();
  }

  async init(): Promise<void> {
    try {
      log.debug('Initializing personalization adapter...', this.exportConfig?.context);
      await authenticationHandler.getAuthDetails();
      const token = authenticationHandler.accessToken;
      log.debug(
        `Authentication type: ${authenticationHandler.isOauthEnabled ? 'OAuth' : 'Token'}`,
        this.exportConfig?.context,
      );

      if (authenticationHandler.isOauthEnabled) {
        log.debug('Setting OAuth authorization header', this.exportConfig?.context);
        this.apiClient.headers({ authorization: token });
        if (this.adapterConfig.cmaConfig) {
          log.debug('Setting OAuth authorization header for CMA client', this.exportConfig?.context);
          this.cmaAPIClient?.headers({ authorization: token });
        }
      } else {
        log.debug('Setting authtoken header', this.exportConfig?.context);
        this.apiClient.headers({ authtoken: token });
        if (this.adapterConfig.cmaConfig) {
          log.debug('Setting authtoken header for CMA client', this.exportConfig?.context);
          this.cmaAPIClient?.headers({ authtoken: token });
        }
      }

      // Personalize V2 (inline targeting): send the version header on every call this step makes,
      // unless the step only exists in V1 (/projects, /audiences). The CMA client never gets it.
      if (this.getApiVersion() === '2' && !this.isV1OnlyEndpoint()) {
        log.debug('Personalize V2: sending x-cs-api-version: 2', this.exportConfig?.context);
        this.apiClient.headers({ [PERSONALIZE_V2_HEADER]: '2' });
      }

      // Ensure the CMA client targets the configured branch. Variant groups, CT
      // links and other stack-CMA endpoints are branch-scoped, so without this
      // header the requests would fall back to the default (main) branch even
      // when the import/export is running against a non-main branch.
      const branchName = (this.config as any)?.branchName;
      if (this.adapterConfig.cmaConfig && branchName) {
        log.debug(`Setting branch header for CMA client: ${branchName}`, this.exportConfig?.context);
        this.cmaAPIClient?.headers({ branch: branchName });
      }

      log.debug('Personalization adapter initialization completed', this.exportConfig?.context);
    } catch (error: any) {
      log.debug(`Personalization adapter initialization failed: ${error}`, this.exportConfig?.context);
    }
  }

  /** The Personalize API version chosen for this run's project ('1' until the V2 check says otherwise). */
  protected getApiVersion(): PersonalizeApiVersion {
    return ((this.config as any)?.modules?.personalize?.apiVersion as PersonalizeApiVersion) || '1';
  }

  /** Steps whose endpoints exist only in V1 (projects, audiences) override this and return true. */
  protected isV1OnlyEndpoint(): boolean {
    return false;
  }

  /**
   * Personalize V2 check (TRD section 1). Asks the project itself: GET /attributes with the V2 header.
   * 200 → '2'; 404 → '1' (V2 is not on for this project); anything else → '1' with a warning.
   * The kill switch (config `modules.personalize.v2 = 'off'` or env CS_CLI_PERSONALIZE_V2=off) always gives '1'.
   * The result is stored on the config so every later step uses it.
   */
  async detectApiVersion(projectUid: string): Promise<PersonalizeApiVersion> {
    const personalize = (this.config as any)?.modules?.personalize ?? {};
    const switchValue = String(process.env.CS_CLI_PERSONALIZE_V2 ?? personalize.v2 ?? 'auto').toLowerCase();
    if (switchValue === 'off' || switchValue === 'false' || switchValue === '0') {
      log.info('Personalize V2 is switched off for this run; using the V1 API.', (this.config as any)?.context);
      personalize.apiVersion = '1';
      return '1';
    }

    let version: PersonalizeApiVersion = '1';
    try {
      await authenticationHandler.getAuthDetails();
      const token = authenticationHandler.accessToken;
      const authHeader = authenticationHandler.isOauthEnabled ? { authorization: token } : { authtoken: token };
      const probe = new HttpClient({
        baseURL: this.adapterConfig.baseURL,
        headers: { 'X-Project-Uid': projectUid, [PERSONALIZE_V2_HEADER]: '2', ...authHeader },
      } as any);
      const res: any = await probe.get('/attributes');
      if (res?.status >= 200 && res?.status < 300) {
        version = '2';
      } else if (res?.status !== 404) {
        log.warn(
          `Personalize V2 check answered ${res?.status}; using the V1 API for this project.`,
          (this.config as any)?.context,
        );
      }
    } catch (error: any) {
      log.warn(
        `Personalize V2 check failed (${error?.message || error}); using the V1 API for this project.`,
        (this.config as any)?.context,
      );
    }
    personalize.apiVersion = version;
    log.info(
      version === '2'
        ? `Personalize project ${projectUid} uses Personalize V2 (inline targeting).`
        : `Personalize project ${projectUid} uses Personalize V1 (audiences).`,
      (this.config as any)?.context,
    );
    return version;
  }

  async projects(options: GetProjectsParams): Promise<ProjectStruct[]> {
    await this.init();
    const getProjectEndPoint = `/projects?connectedStackApiKey=${options.connectedStackApiKey}`;
    log.debug(`Making API call to: ${getProjectEndPoint}`, this.exportConfig?.context);

    try {
      const data = await this.apiClient.get(getProjectEndPoint);
      const result = (await this.handleVariantAPIRes(data)) as ProjectStruct[];
      log.debug(`Fetched ${result?.length || 0} projects`, this.exportConfig?.context);

      // Update progress for each project fetched
      result?.forEach((project) => {
        this.updateProgress(true, `project: ${project.name || project.uid}`, undefined, 'Projects');
      });

      return result;
    } catch (error: any) {
      log.debug(`Failed to fetch projects: ${error}`, this.exportConfig?.context);
      throw error;
    }
  }

  /**
   * This TypeScript function creates a project by making an asynchronous API call to retrieve project
   * data.
   * @param {CreateProjectInput} input - The `input` parameter in the `createProject` function likely
   * represents the data needed to create a new project. It could include details such as the project
   * name, description, owner, deadline, or any other relevant information required to set up a new
   * project.
   * @returns The `createProject` function is returning a Promise that resolves to either a
   * `ProjectStruct` object or `void`.
   */
  async createProject(project: CreateProjectInput): Promise<ProjectStruct> {
    log.debug(`Creating project: ${project.name}`, this.exportConfig?.context);
    const data = await this.apiClient.post<ProjectStruct>('/projects', project);
    const result = (await this.handleVariantAPIRes(data)) as ProjectStruct;
    log.info(`Project created successfully: ${result?.uid}`, this.exportConfig?.context);
    return result;
  }

  /**
   * The function `createAttribute` asynchronously retrieves attribute data from an API endpoint.
   * @param {CreateAttributeInput} input - The `input` parameter in the `createAttribute` function is
   * of type `CreateAttributeInput`. This parameter likely contains the necessary data or information
   * needed to create a new attribute.
   * @returns The `createAttribute` function is returning the data obtained from a GET request to the
   * `/attributes` endpoint using the `apiClient` with the input provided. The data returned is of type
   * `ProjectStruct`.
   */
  async createAttribute(attribute: CreateAttributeInput): Promise<AttributeStruct> {
    log.debug(`Creating attribute: ${attribute.name}`, this.exportConfig?.context);
    const data = await this.apiClient.post<AttributeStruct>('/attributes', attribute);
    const result = (await this.handleVariantAPIRes(data)) as AttributeStruct;
    log.info(`Attribute created successfully: ${result?.name || result?.uid}`, this.exportConfig?.context );
    return result;
  }

  async getExperiences(): Promise<ExperienceStruct[]> {
    log.debug('Fetching experiences from personalization API', this.exportConfig?.context);
    const getExperiencesEndPoint = `/experiences`;

    try {
      const data = await this.apiClient.get(getExperiencesEndPoint);
      const result = (await this.handleVariantAPIRes(data)) as ExperienceStruct[];
      log.debug(`Fetched ${result?.length || 0} experiences`, this.exportConfig?.context);

      // Update progress for each experience fetched
      result?.forEach((experience) => {
        this.updateProgress(true, `experience: ${experience.name || experience.uid}`, undefined, 'Experiences');
      });

      return result;
    } catch (error: any) {
      log.debug(`Failed to fetch experiences: ${error}`, this.exportConfig?.context);
      throw error;
    }
  }

  async getExperience(experienceUid: string): Promise<ExperienceStruct | void> {
    log.debug(`Fetching experience: ${experienceUid}`, this.exportConfig?.context);
    const getExperiencesEndPoint = `/experiences/${experienceUid}`;
    if (this.apiClient.requestConfig?.().data) {
      delete this.apiClient.requestConfig?.().data; // explicitly prevent any accidental body
    }
    const data = await this.apiClient.get(getExperiencesEndPoint);
    const result = (await this.handleVariantAPIRes(data)) as ExperienceStruct;
    log.debug(`Experience fetched successfully: ${result?.uid}`, this.exportConfig?.context);
    return result;
  }

  async getExperienceVersions(experienceUid: string): Promise<ExperienceStruct | void> {
    log.debug(`Fetching versions for experience: ${experienceUid}`, this.exportConfig?.context);
    const getExperiencesVersionsEndPoint = `/experiences/${experienceUid}/versions`;
    if (this.apiClient.requestConfig?.().data) {
      delete this.apiClient.requestConfig?.().data; // explicitly prevent any accidental body
    }
    const data = await this.apiClient.get(getExperiencesVersionsEndPoint);
    const result = (await this.handleVariantAPIRes(data)) as ExperienceStruct;
    log.info(`Experience versions fetched successfully for: ${experienceUid}`, this.exportConfig?.context );
    return result;
  }

  async createExperienceVersion(
    experienceUid: string,
    input: CreateExperienceVersionInput,
  ): Promise<ExperienceStruct | void> {
    log.debug(`Creating experience version for: ${experienceUid}`, this.exportConfig?.context);
    const createExperiencesVersionsEndPoint = `/experiences/${experienceUid}/versions`;
    const data = await this.apiClient.post(createExperiencesVersionsEndPoint, input);
    const result = (await this.handleVariantAPIRes(data)) as ExperienceStruct;
    log.debug(`Experience version created successfully for: ${experienceUid}`, this.exportConfig?.context);
    return result;
  }

  async updateExperienceVersion(
    experienceUid: string,
    versionId: string,
    input: CreateExperienceVersionInput,
    options: { keepShortUid?: boolean } = {},
  ): Promise<ExperienceStruct | void> {
    log.debug(`Updating experience version: ${versionId} for experience: ${experienceUid}`, this.exportConfig?.context);
    // loop through input and remove shortId from variant (kept when echoing the version back, e.g. to pause it)
    if (input?.variants && !options.keepShortUid) {
      input.variants = input.variants.map(({ shortUid, ...rest }) => rest);
      log.debug(`Processed ${input.variants.length} variants for update`, this.exportConfig?.context);
    }
    const updateExperiencesVersionsEndPoint = `/experiences/${experienceUid}/versions/${versionId}`;
    const data = await this.apiClient.put(updateExperiencesVersionsEndPoint, input);
    const result = (await this.handleVariantAPIRes(data)) as ExperienceStruct;
    log.debug(`Experience version updated successfully: ${versionId}`, this.exportConfig?.context);
    return result;
  }

  async getVariantGroup(input: GetVariantGroupInput): Promise<VariantGroupStruct | void> {
    log.debug(`Fetching variant group for experience: ${input.experienceUid}`, this.exportConfig?.context);
    if (this.cmaAPIClient) {
      const getVariantGroupEndPoint = `/variant_groups`;
      const data = await this.cmaAPIClient
        .queryParams({ experience_uid: input.experienceUid })
        .get(getVariantGroupEndPoint);
      const result = (await this.handleVariantAPIRes(data)) as VariantGroupStruct;
      log.debug(`Variant group fetched successfully for experience: ${input?.experienceUid}`, this.exportConfig?.context );
      return result;
    } else {
      log.debug('CMA API client not available for variant group fetch', this.exportConfig?.context);
    }
  }

  async updateVariantGroup(input: VariantGroup): Promise<VariantGroup | void> {
    log.debug(`Updating variant group: ${input.uid}`, this.exportConfig?.context);
    if (this.cmaAPIClient) {
      const updateVariantGroupEndPoint = `/variant_groups/${input.uid}`;
      const data = await this.cmaAPIClient.put(updateVariantGroupEndPoint, input);
      const result = (await this.handleVariantAPIRes(data)) as VariantGroup;
      log.debug(`Variant group updated successfully: ${input?.uid}`, this.exportConfig?.context );
      return result;
    } else {
      log.debug('CMA API client not available for variant group update', this.exportConfig?.context);
    }
  }

  async getEvents(): Promise<EventStruct[] | void> {
    log.debug('Fetching events from personalization API', this.exportConfig?.context);
    try {
      const data = await this.apiClient.get<EventStruct>('/events');
      const result = (await this.handleVariantAPIRes(data)) as EventStruct[];
      log.debug(`Fetched ${result?.length || 0} events`, this.exportConfig?.context);
      return result;
    } catch (error: any) {
      log.debug(`Failed to fetch events: ${error}`, this.exportConfig?.context);
      // Return empty array instead of throwing to prevent spinner from hanging
      throw error;
    }
  }

  async createEvents(event: CreateEventInput): Promise<void | EventStruct> {
    const data = await this.apiClient.post<EventStruct>('/events', event);
    const result = (await this.handleVariantAPIRes(data)) as EventStruct;
    log.info(`Event created successfully: ${result?.uid}`, this.exportConfig?.context );
    return result;
  }

  async getAudiences(): Promise<AudienceStruct[] | void> {
    log.debug('Fetching audiences from personalization API', this.exportConfig?.context);
    try {
      const data = await this.apiClient.get<AudienceStruct>('/audiences');
      const result = (await this.handleVariantAPIRes(data)) as AudienceStruct[];
      log.debug(`Fetched ${result?.length || 0} audiences`, this.exportConfig?.context);
      return result;
    } catch (error: any) {
      log.debug(`Failed to fetch audiences: ${error}`, this.exportConfig?.context);
      // Return empty array instead of throwing to prevent spinner from hanging
      throw error;
    }
  }

  async getAttributes(): Promise<AttributeStruct[] | void> {
    log.debug('Fetching attributes from personalization API', this.exportConfig?.context );
    const data = await this.apiClient.get<AttributeStruct>('/attributes');
    const result = (await this.handleVariantAPIRes(data)) as AttributeStruct[];
    log.info(`Fetched ${result?.length || 0} attributes`, this.exportConfig?.context );
    return result;
  }

  /**
   * @param {CreateAudienceInput} audience - The `audience` parameter in the `createAudience` function is
   * of type `CreateAudienceInput`. This parameter likely contains the necessary data or information
   * needed to create a new audience.
   * @returns The `createAudience` function is returning the data obtained from a GET request to the
   * `/audiences` endpoint using the `apiClient` with the input provided. The data returned is of type
   * `AudienceStruct`.
   */
  async createAudience(audience: CreateAudienceInput): Promise<void | AudienceStruct> {
    log.debug(`Creating audience: ${audience.name}`, this.exportConfig?.context);
    const data = await this.apiClient.post<AudienceStruct>('/audiences', audience);
    const result = (await this.handleVariantAPIRes(data)) as AudienceStruct;
    log.info(`Audience created successfully: ${result?.name || result?.uid}`, this.exportConfig?.context );
    return result;
  }

  /**
   * @param {CreateExperienceInput} experience - The `experience` parameter in the `createExperience` function is
   * of type `CreateExperienceInput`. This parameter likely contains the necessary data or information
   * needed to create a new audience.
   * @returns The `createExperience` function is returning the data obtained from a GET request to the
   * `/experiences` endpoint using the `apiClient` with the input provided. The data returned is of type
   * `ExperienceStruct`.
   */
  async createExperience(experience: CreateExperienceInput): Promise<void | ExperienceStruct> {
    log.debug(`Creating experience: ${experience.name}`, this.exportConfig?.context);
    const data = await this.apiClient.post<ExperienceStruct>('/experiences', experience);
    const result = (await this.handleVariantAPIRes(data)) as ExperienceStruct;
    log.info(`Experience created successfully: ${result?.name || result?.uid}`, this.exportConfig?.context );
    return result;
  }

  /**
   * @param {UpdateExperienceInput} experience - The `experience` parameter in the `updateCTsInExperience` function is
   * of type `UpdateExperienceInput`. This parameter likely contains the necessary data or information
   * needed to attach CT in new created experience.
   */
  async updateCTsInExperience(
    experience: UpdateExperienceInput,
    experienceUid: string,
  ): Promise<void | CMSExperienceStruct> {
    log.debug(`Updating content types in experience: ${experienceUid}`, this.exportConfig?.context);
    const updateCTInExpEndPoint = `/experiences/${experienceUid}/cms-integration/variant-group`;
    const data = await this.apiClient.post<CMSExperienceStruct>(updateCTInExpEndPoint, experience);
    const result = (await this.handleVariantAPIRes(data)) as CMSExperienceStruct;
    log.info(`Content types updated successfully in experience: ${experienceUid}`, this.exportConfig?.context );
    return result;
  }

  /**
   * @param {UpdateExperienceInput} experienceUid - The `experienceUid` parameter in the `getCTsFromExperience` function is
   * of type `string`. This parameter likely contains the necessary data or information
   * needed to fetch CT details related to experience.
   */
  async getCTsFromExperience(experienceUid: string): Promise<void | CMSExperienceStruct> {
    log.debug(`Fetching content types from experience: ${experienceUid}`, this.exportConfig?.context);
    const getCTFromExpEndPoint = `/experiences/${experienceUid}/cms-integration/variant-group`;
    const data = await this.apiClient.get<CMSExperienceStruct>(getCTFromExpEndPoint);
    const result = (await this.handleVariantAPIRes(data)) as CMSExperienceStruct;
    log.info(`Content types fetched successfully from experience: ${experienceUid}`, this.exportConfig?.context );
    return result;
  }

  /**
   * Handles the API response for variant requests.
   * @param res - The API response object.
   * @returns The variant API response data.
   * @throws If the API response status is not within the success range, an error message is thrown.
   */
  async handleVariantAPIRes(res: APIResponse): Promise<VariantAPIRes> {
    const { status, data } = res;
    log.debug(`API response status: ${status}`, this.exportConfig?.context);

    if (status >= 200 && status < 300) {
      log.debug('API request successful', this.exportConfig?.context);
      return data;
    }

    log.debug(`API request failed with status: ${status}`, this.exportConfig?.context);
    // Refresh the access token if it has expired
    await authenticationHandler.refreshAccessToken(res);

    const error = toPersonalizeAPIError(status, data);
    log.debug(`API error: ${error.message}`, this.exportConfig?.context);
    throw error;
  }
}
