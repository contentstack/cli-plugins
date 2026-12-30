import map from 'lodash/map';
import fill from 'lodash/fill';
import last from 'lodash/last';
import chunk from 'lodash/chunk';
import isEmpty from 'lodash/isEmpty';
import entries from 'lodash/entries';
import isEqual from 'lodash/isEqual';
import {
  log,
  CLIProgressManager,
  configHandler,
  getSessionLogPath,
  handleAndLogError,
} from '@contentstack/cli-utilities';
import { ExportConfig, ModuleClassParams } from '../../types';

export type ApiOptions = {
  uid?: string;
  url?: string;
  module: ApiModuleType;
  queryParam?: Record<any, any>;
  resolve: (value: any) => void;
  reject: (error: any) => void;
  additionalInfo?: Record<any, any>;
};

export type CompleteProgressOptions = {
  moduleName?: string;
  customSuccessMessage?: string;
  customWarningMessage?: string;
  context?: Record<string, any>;
};

export type EnvType = {
  module: string;
  totalCount: number;
  apiBatches?: number[];
  concurrencyLimit: number;
  apiParams?: ApiOptions;
};

export type CustomPromiseHandlerInput = {
  index: number;
  batchIndex: number;
  element?: Record<string, any>;
  apiParams?: ApiOptions;
  isLastRequest: boolean;
};

export type CustomPromiseHandler = (input: CustomPromiseHandlerInput) => Promise<any>;

export type ApiModuleType =
  | 'stack'
  | 'asset'
  | 'assets'
  | 'entry'
  | 'entries'
  | 'content-type'
  | 'content-types'
  | 'stacks'
  | 'versioned-entries'
  | 'download-asset'
  | 'export-taxonomy';

export default abstract class BaseClass {
  readonly client: any;
  public exportConfig: ExportConfig;
  protected progressManager: CLIProgressManager | null = null;
  protected currentModuleName: string = '';

  constructor({ exportConfig, stackAPIClient }: Omit<ModuleClassParams, 'moduleName'>) {
    this.client = stackAPIClient;
    this.exportConfig = exportConfig;
  }

  static printFinalSummary(): void {
    CLIProgressManager.printGlobalSummary();
  }

  /**
   * Create simple progress manager
   */
  protected createSimpleProgress(moduleName: string, total?: number): CLIProgressManager {
    this.currentModuleName = moduleName;
    const logConfig = configHandler.get('log') || {};
    const showConsoleLogs = logConfig.showConsoleLogs ?? false; // Default to true for better UX
    this.progressManager = CLIProgressManager.createSimple(moduleName, total, showConsoleLogs);
    return this.progressManager;
  }

  /**
   * Create nested progress manager
   */
  protected createNestedProgress(moduleName: string): CLIProgressManager {
    this.currentModuleName = moduleName;
    const logConfig = configHandler.get('log') || {};
    const showConsoleLogs = logConfig.showConsoleLogs ?? false; // Default to true for better UX
    this.progressManager = CLIProgressManager.createNested(moduleName, showConsoleLogs);
    return this.progressManager;
  }

  /**
   * Complete progress manager
   */
  protected completeProgress(success: boolean = true, error?: string): void {
    this.progressManager?.complete(success, error);
    this.progressManager = null;
  }

  /**
   * Complete progress and log success/warning message based on errors
   * Checks the progress manager's failure count to determine if errors occurred
   * @param options - Options object containing:
   *   - moduleName: The module name to generate the message (e.g., 'Assets', 'Entries')
   *                 If not provided, uses this.currentModuleName
   *   - customSuccessMessage: Optional custom success message. If not provided, generates: "{moduleName} have been exported successfully!"
   *   - customWarningMessage: Optional custom warning message. If not provided, generates: "{moduleName} have been exported with some errors. Please check the logs at: {sessionLogPath}"
   *   - context: Optional context for logging
   */
  protected completeProgressWithMessage(options?: CompleteProgressOptions): void {
    const logContext = options?.context || this.exportConfig?.context || {};
    const failureCount = this.progressManager?.getFailureCount() || 0;
    const hasErrors = failureCount > 0;
    const name = options?.moduleName || this.currentModuleName || 'Module';

    // Generate default messages if not provided
    const successMessage = options?.customSuccessMessage || `${name} have been exported successfully!`;
    const sessionLogPath = getSessionLogPath();
    const warningMessage =
      options?.customWarningMessage ||
      `${name} have been exported with some errors. Please check the logs at: ${sessionLogPath}`;

    this.completeProgress(true);

    if (hasErrors) {
      log.warn(warningMessage, logContext);
    } else {
      log.success(successMessage, logContext);
    }
  }

  protected async withLoadingSpinner<T>(message: string, action: () => Promise<T>): Promise<T> {
    const logConfig = configHandler.get('log') || {};
    const showConsoleLogs = logConfig.showConsoleLogs ?? false;

    if (showConsoleLogs) {
      // If console logs are enabled, don't show spinner, just execute the action
      return await action();
    }
    return await CLIProgressManager.withLoadingSpinner(message, action);
  }

  get stack(): any {
    return this.client;
  }

  delay(ms: number): Promise<void> {
    /* eslint-disable no-promise-executor-return */
    return new Promise((resolve) => setTimeout(resolve, ms <= 0 ? 0 : ms));
  }

  makeConcurrentCall(env: EnvType, promisifyHandler?: CustomPromiseHandler): Promise<void> {
    const { module, apiBatches, totalCount, apiParams, concurrencyLimit } = env;

    if (this.exportConfig.paceRequests) return this.runPaced(env, promisifyHandler);

    /* eslint-disable no-async-promise-executor */
    return new Promise(async (resolve) => {
      let batchNo = 0;
      let isLastRequest = false;
      const batch = fill(Array.from({ length: Number.parseInt(String(totalCount / 100), 10) }), 100);

      if (totalCount % 100) batch.push(100);

      const batches: Array<number | any> =
        apiBatches ||
        chunk(
          map(batch, (skip: number, i: number) => skip * i),
          concurrencyLimit,
        );

      /* eslint-disable no-promise-executor-return */
      if (isEmpty(batches)) return resolve();

      for (const [batchIndex, batch] of entries(batches)) {
        batchNo += 1;
        const allPromise = [];
        const start = Date.now();

        for (const [index, element] of entries(batch)) {
          let promise;
          isLastRequest = isEqual(last(batch), element) && isEqual(last(batches), batch);

          if (promisifyHandler instanceof Function) {
            promise = promisifyHandler({
              apiParams,
              element,
              isLastRequest,
              index: Number(index),
              batchIndex: Number(batchIndex),
            });
          } else if (apiParams?.queryParam) {
            apiParams.queryParam.skip = element;
            promise = this.makeAPICall(apiParams, isLastRequest);
          }

          allPromise.push(promise);
        }

        /* eslint-disable no-await-in-loop */
        const settledResults = await Promise.allSettled(allPromise);
        settledResults.forEach((result) => {
          if (result.status === 'rejected') {
            handleAndLogError(
              result.reason,
              { ...this.exportConfig.context },
              `Unhandled rejection in '${module}' batch ${batchNo}`,
            );
          }
        });
        /* eslint-disable no-await-in-loop */
        await this.logMsgAndWaitIfRequired(module, start, batchNo);

        if (isLastRequest) resolve();
      }
    });
  }

  /**
   * Processes the items in order, starting the next one as soon as one finishes. The API client spaces the
   * requests itself, so there is no wait between batches. Batches only set the concurrency and the log lines.
   */
  private async runPaced(
    { module, apiBatches, totalCount, apiParams, concurrencyLimit }: EnvType,
    promisifyHandler?: CustomPromiseHandler,
  ): Promise<void> {
    const pages = Array.from({ length: Math.ceil(totalCount / 100) }, (_, page) => page * 100);
    const batches = (apiBatches || chunk(pages, concurrencyLimit)) as any[][];
    const items = batches.flatMap((batch, batchIndex) =>
      batch.map((element, index) => ({ element, index, batchIndex })),
    );
    const progress = batches.map((batch) => ({ left: batch.length, start: 0 }));
    const width = batches.reduce((largest, batch) => Math.max(largest, batch.length), 0);
    let next = 0;

    const worker = async (): Promise<void> => {
      while (next < items.length) {
        const isLastRequest = next === items.length - 1;
        const { element, index, batchIndex } = items[next++];
        const batch = progress[batchIndex];
        batch.start ||= Date.now();

        try {
          if (promisifyHandler instanceof Function) {
            await promisifyHandler({ apiParams, element, isLastRequest, index, batchIndex });
          } else if (apiParams?.queryParam) {
            apiParams.queryParam.skip = element;
            await this.makeAPICall(apiParams, isLastRequest);
          }
        } catch (error) {
          handleAndLogError(
            error,
            { ...this.exportConfig.context },
            `Unhandled rejection in '${module}' batch ${batchIndex + 1}`,
          );
        }

        if (--batch.left === 0) this.logBatchComplete(module, Date.now() - batch.start, batchIndex + 1, 0);
      }
    };

    await Promise.all(Array.from({ length: width }, worker));
  }

  /**
   * @method logMsgAndWaitIfRequired
   * @param module string
   * @param start number
   * @param batchNo number
   * @returns Promise<void>
   */
  async logMsgAndWaitIfRequired(module: string, start: number, batchNo: number): Promise<void> {
    const exeTime = Date.now() - start;
    const waitTime = exeTime < 1000 ? 1000 - exeTime : 0;
    this.logBatchComplete(module, exeTime, batchNo, waitTime);

    if (waitTime) await this.delay(waitTime);
  }

  private logBatchComplete(module: string, exeTime: number, batchNo: number, waitTime: number): void {
    log.success(
      `Batch No. ${batchNo} of ${module} is complete. Time taken: ${exeTime} milliseconds`,
      this.exportConfig.context,
    );

    if (this.exportConfig.modules.assets.displayExecutionTime) {
      console.log(`Time taken to execute: ${exeTime} milliseconds; wait time: ${waitTime} milliseconds`);
    }
  }

  /**
   * Wraps a caller-supplied resolve/reject callback so that if the callback itself throws
   * (e.g. a bug while writing/logging the result), the failure is caught right here and
   * always recorded via handleAndLogError, instead of turning into a rejected promise that
   * a caller further up the chain may or may not notice.
   */
  private guardCallback(
    callback: (value: any) => void,
    moduleName: ApiModuleType,
    context: Record<string, any>,
  ): (value: any) => void {
    return (value: any) => {
      try {
        callback(value);
      } catch (error) {
        handleAndLogError(
          error,
          { ...this.exportConfig.context, ...context },
          `Unhandled error while processing '${moduleName}' API result`,
        );
      }
    };
  }

  /**
   * @method makeAPICall
   * @param {Record<string, any>} options - Api related params
   * @param {Record<string, any>} isLastRequest - Boolean
   * @returns Promise<any>
   */
  makeAPICall(
    { module: moduleName, reject, resolve, url = '', uid = '', additionalInfo, queryParam = {} }: ApiOptions,
    isLastRequest = false,
  ): Promise<any> {
    const safeResolve = this.guardCallback(resolve, moduleName, { uid, additionalInfo });
    const safeReject = this.guardCallback(reject, moduleName, { uid, additionalInfo });

    switch (moduleName) {
      case 'asset':
        return this.stack
          .asset(uid)
          .fetch(queryParam)
          .then((response: any) => safeResolve({ response, isLastRequest, additionalInfo }))
          .catch((error: Error) => safeReject({ error, isLastRequest, additionalInfo }));
      case 'assets':
        return this.stack
          .asset()
          .query(queryParam)
          .find()
          .then((response: any) => safeResolve({ response, isLastRequest, additionalInfo }))
          .catch((error: Error) => safeReject({ error, isLastRequest, additionalInfo }));
      case 'download-asset':
        return this.stack
          .asset()
          .download({ url, responseType: 'stream' })
          .then((response: any) => safeResolve({ response, isLastRequest, additionalInfo }))
          .catch((error: any) => safeReject({ error, isLastRequest, additionalInfo }));
      case 'export-taxonomy':
        return this.stack
          .taxonomy(uid)
          .export(queryParam)
          .then((response: any) => safeResolve({ response, uid }))
          .catch((error: any) => safeReject({ error, uid }));
      default:
        return Promise.resolve();
    }
  }

  protected applyQueryFilters(requestObject: any, moduleName: string): any {
    if (this.exportConfig.query?.modules?.[moduleName]) {
      const moduleQuery = this.exportConfig.query.modules[moduleName];
      // Merge the query parameters with existing requestObject
      if (moduleQuery) {
        if (!requestObject.query) {
          requestObject.query = moduleQuery;
        }
        Object.assign(requestObject.query, moduleQuery);
      }
    }
    return requestObject;
  }
}
