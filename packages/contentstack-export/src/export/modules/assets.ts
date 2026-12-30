import map from 'lodash/map';
import { cliux, getChalk } from '@contentstack/cli-utilities';
import chunk from 'lodash/chunk';
import first from 'lodash/first';
import merge from 'lodash/merge';
import filter from 'lodash/filter';
import uniqBy from 'lodash/uniqBy';
import values from 'lodash/values';
import entries from 'lodash/entries';
import isEmpty from 'lodash/isEmpty';
import includes from 'lodash/includes';
import progress from 'progress-stream';
import { createWriteStream, rmSync } from 'node:fs';
import { resolve as pResolve } from 'node:path';
import {
  FsUtility,
  getDirectories,
  configHandler,
  log,
  handleAndLogError,
  messageHandler,
  CLIProgressManager,
  FEATURE,
} from '@contentstack/cli-utilities';
import { PATH_CONSTANTS } from '../../constants';

import config from '../../config';
import { ModuleClassParams, GlobalSummary } from '../../types';
import BaseClass, { CustomPromiseHandler, CustomPromiseHandlerInput } from './base-class';
import { ExportSpaces, type AssetExportCounts } from '@contentstack/cli-asset-management';
import {
  getExportBasePath,
  PROCESS_NAMES,
  MODULE_CONTEXTS,
  PROCESS_STATUS,
  MODULE_NAMES,
  getOrgUid,
} from '../../utils';
import { handle } from '@oclif/core';

export default class ExportAssets extends BaseClass {
  private assetsRootPath: string;
  public assetConfig = config.modules.assets;
  private assetsFolder: Record<string, unknown>[] = [];
  public versionedAssets: Record<string, unknown>[] = [];

  constructor({ exportConfig, stackAPIClient }: ModuleClassParams) {
    super({ exportConfig, stackAPIClient });
    this.exportConfig.context.module = MODULE_CONTEXTS.ASSETS;
    this.currentModuleName = MODULE_NAMES[MODULE_CONTEXTS.ASSETS];
  }

  get commonQueryParam(): Record<string, unknown> {
    return {
      skip: 0,
      asc: 'created_at',
      include_count: false,
    };
  }

  // globalSummary is runtime-accessible but typed private; feature-detect the shape and return null
  // so callers degrade instead of throwing if a future cli-utilities version changes it.
  private getGlobalSummary(): GlobalSummary | null {
    const gs = (CLIProgressManager as unknown as { globalSummary?: GlobalSummary | null }).globalSummary;
    if (
      !gs ||
      typeof gs.getModules !== 'function' ||
      typeof gs.registerModule !== 'function' ||
      typeof gs.startModule !== 'function' ||
      typeof gs.completeModule !== 'function'
    ) {
      return null;
    }
    return gs;
  }

  /**
   * Bug 3 — push real CS Assets entity counts into the final EXPORT summary: override the ASSETS
   * module to count downloaded binaries only, and add dedicated ASSET TYPES / FIELDS / FOLDERS rows.
   * Drives the global summary directly (no cli-utilities change); the live multibar is unaffected.
   * The ASSETS strategy is set to Default so applyStrategyCorrections does not overwrite these.
   */
  private applyAssetSummaryCounts(counts: AssetExportCounts): void {
    const gs = this.getGlobalSummary();
    if (!gs) {
      log.debug('Global summary shape unavailable; skipping CS Assets summary count overrides', this.exportConfig.context);
      return;
    }

    try {
      // createNested() registers the module under an upper-cased name, so match that when overriding.
      const assetsModule = gs.getModules().get(this.currentModuleName.toUpperCase());
      if (assetsModule) {
        assetsModule.successCount = counts.assets;
        // Metadata records lost to permanently-failed page fetches + failed binary downloads —
        // recoverable via re-export/query-export, so they surface as failures instead of aborting.
        assetsModule.failureCount = counts.failedAssets ?? 0;
      }

      const extraRows: Array<[string, number]> = [
        ['ASSET TYPES', counts.assetTypes],
        ['FIELDS', counts.fields],
        ['FOLDERS', counts.folders],
      ];
      for (const [name, n] of extraRows) {
        gs.registerModule(name, n);
        gs.startModule(name);
        const m = gs.getModules().get(name);
        if (m) {
          m.successCount = n;
          m.failureCount = 0;
        }
        gs.completeModule(name, true);
      }
    } catch (e) {
      log.debug(`Failed to apply CS Assets summary counts: ${e}`, this.exportConfig.context);
    }
  }

  // Records the skip in the final summary via the failure channel, which is the only per-module
  // slot carrying a message. createNestedProgress is intentionally not used: it would render an
  // empty "ASSETS:" live section.
  private markAssetsSkippedInSummary(reason: string): void {
    const gs = this.getGlobalSummary();
    if (!gs) {
      log.debug('Global summary shape unavailable; skipping ASSETS skip row', this.exportConfig.context);
      return;
    }

    try {
      const name = this.currentModuleName.toUpperCase();
      gs.registerModule(name);
      gs.startModule(name);
      const module = gs.getModules().get(name);
      if (module) {
        module.failures.push({ item: reason, error: reason });
        module.status = 'failed';
        module.endTime = Date.now();
      }
    } catch (e) {
      log.debug(`Failed to mark ASSETS as skipped in summary: ${e}`, this.exportConfig.context);
    }
  }

  async start(): Promise<void> {
    const csAssetsInPlan = this.exportConfig.planStatus?.[FEATURE.ASSET_MANAGEMENT]?.is_part_of_plan;
    if (csAssetsInPlan && this.exportConfig.management_token) {
      const warning =
        'Skipping Contentstack Assets export: management token authentication is not supported by the Assets APIs. ' +
        'Entry-to-asset references will NOT resolve in the exported content. ' +
        'Re-run the export with a logged-in session (auth token or OAuth) to export Contentstack Assets.';
      this.markAssetsSkippedInSummary(warning);
      return;
    }

    const linkedWorkspaces = this.exportConfig.linkedWorkspaces ?? [];

    if (linkedWorkspaces.length > 0) {
      const csAssetsUrl = this.exportConfig.region?.csAssetsUrl;
      if (!csAssetsUrl) {
        handleAndLogError(
          new Error(
            'Contentstack Assets URL is required for CS Assets export. Ensure your region is configured with csAssetsUrl.',
          ),
          {
            ...this.exportConfig.context,
            message:
              'Contentstack Assets URL is required for CS Assets export. Ensure your region is configured with csAssetsUrl.',
          },
        );
        this.completeProgressWithMessage({
          moduleName: 'Contentstack Assets',
          customWarningMessage:
            'Contentstack Assets export was skipped: csAssetsUrl is not configured. CS Assets assets will not be exported.',
          context: this.exportConfig.context,
        });
        cliux.print(
          'Contentstack Assets URL is required for CS Assets export. Ensure your region is configured with csAssetsUrl.',
          { color: 'yellow' },
        );
        return;
      }
      log.debug(
        `Exporting with CS Assets: ${csAssetsUrl} (linked_workspaces from exportConfig)`,
        this.exportConfig.context,
      );
      this.exportConfig.org_uid = this.exportConfig.org_uid || (await getOrgUid(this.exportConfig));
      const progress = this.createNestedProgress(this.currentModuleName);
      try {
        const legacyModuleConfig = (this.exportConfig.modules as Record<string, any>)['asset-management'];
        const csAssetsModuleConfig = this.exportConfig.modules['cs-assets'] || legacyModuleConfig;
        if (!this.exportConfig.modules['cs-assets'] && legacyModuleConfig) {
          log.warn('Config key "modules.asset-management" is deprecated. Please rename it to "modules.cs-assets".');
        }
        const exporter = new ExportSpaces({
          linkedWorkspaces,
          exportDir: this.exportConfig.exportDir,
          branchName: this.exportConfig.branchName || 'main',
          csAssetsUrl,
          org_uid: this.exportConfig.org_uid ?? '',
          apiKey: this.exportConfig.apiKey,
          context: this.exportConfig.context as unknown as Record<string, unknown>,
          securedAssets: this.exportConfig.securedAssets,
          chunkFileSizeMb: csAssetsModuleConfig?.chunkFileSizeMb,
          apiConcurrency: csAssetsModuleConfig?.apiConcurrency,
          downloadAssetsConcurrency: csAssetsModuleConfig?.downloadAssetsConcurrency,
          pageSize: csAssetsModuleConfig?.pageSize,
          fetchConcurrency: csAssetsModuleConfig?.fetchConcurrency,
        });
        exporter.setParentProgressManager(progress);
        const counts = await exporter.start();
        // Surface real entity counts in the final summary: ASSETS = downloaded binaries, plus
        // dedicated ASSET TYPES / FIELDS / FOLDERS rows. Live multibar is untouched.
        this.applyAssetSummaryCounts(counts);
        this.completeProgressWithMessage();
      } catch (error) {
        this.completeProgress(false, (error as Error)?.message ?? 'Contentstack Assets export failed');
        throw error;
      }
      return;
    }

    log.debug('Using legacy asset export (no linked_workspaces in exportConfig)', this.exportConfig.context);

    this.assetsRootPath = pResolve(
      this.exportConfig.exportDir,
      (this.assetsRootPath = pResolve(getExportBasePath(this.exportConfig), this.assetConfig.dirName)),
    );
    log.debug(`Assets root path resolved to: ${this.assetsRootPath}`, this.exportConfig.context);
    log.debug('Fetching assets and folders count...', this.exportConfig.context);
    // NOTE step 1: Get assets and it's folder count in parallel
    const [assetsCount, assetsFolderCount] = await this.withLoadingSpinner(
      `${getChalk().bold('ASSETS')}: Analyzing stack content...`,
      () => Promise.all([this.getAssetsCount(), this.getAssetsCount(true)]),
    );

    // Create nested progress manager
    const progress = this.createNestedProgress(this.currentModuleName);

    // Add sub-processes
    if (typeof assetsFolderCount === 'number' && assetsFolderCount > 0) {
      progress.addProcess(PROCESS_NAMES.ASSET_FOLDERS, assetsFolderCount);
    }
    if (typeof assetsCount === 'number' && assetsCount > 0) {
      progress.addProcess(PROCESS_NAMES.ASSET_METADATA, assetsCount);
      progress.addProcess(PROCESS_NAMES.ASSET_DOWNLOADS, assetsCount);
    }

    try {
      // Process asset folders
      if (typeof assetsFolderCount === 'number' && assetsFolderCount > 0) {
        progress
          .startProcess(PROCESS_NAMES.ASSET_FOLDERS)
          .updateStatus(PROCESS_STATUS[PROCESS_NAMES.ASSET_FOLDERS].FETCHING, PROCESS_NAMES.ASSET_FOLDERS);
        await this.getAssetsFolders(assetsFolderCount);
        progress.completeProcess(PROCESS_NAMES.ASSET_FOLDERS, true);
      }

      // Process asset metadata
      if (typeof assetsCount === 'number' && assetsCount > 0) {
        progress
          .startProcess(PROCESS_NAMES.ASSET_METADATA)
          .updateStatus(PROCESS_STATUS[PROCESS_NAMES.ASSET_METADATA].FETCHING, PROCESS_NAMES.ASSET_METADATA);
        await this.getAssets(assetsCount);
        progress.completeProcess(PROCESS_NAMES.ASSET_METADATA, true);
      }

      // Get versioned assets
      if (!isEmpty(this.versionedAssets) && this.assetConfig.includeVersionedAssets) {
        log.debug('Fetching versioned assets metadata...', this.exportConfig.context);
        progress.updateStatus(
          PROCESS_STATUS[PROCESS_NAMES.ASSET_METADATA].FETCHING_VERSION,
          PROCESS_NAMES.ASSET_METADATA,
        );
        await this.getVersionedAssets();
      }

      // Download all assets
      if (typeof assetsCount === 'number' && assetsCount > 0) {
        progress
          .startProcess(PROCESS_NAMES.ASSET_DOWNLOADS)
          .updateStatus(PROCESS_STATUS[PROCESS_NAMES.ASSET_DOWNLOADS].DOWNLOADING, PROCESS_NAMES.ASSET_DOWNLOADS);
        log.debug('Starting download of all assets...', this.exportConfig.context);
        await this.downloadAssets();
        progress.completeProcess(PROCESS_NAMES.ASSET_DOWNLOADS, true);
      }

      this.completeProgressWithMessage();
    } catch (error) {
      this.completeProgress(false, error?.message || 'Asset export failed');
    }
  }

  /**
   * @method getAssetsFolders
   * @param {number} totalCount number
   * @returns Promise<any|void>
   */
  getAssetsFolders(totalCount: number | void): Promise<Promise<void> | void> {
    if (!totalCount) return Promise.resolve();

    const queryParam = {
      ...this.commonQueryParam,
      query: { is_dir: true },
    };

    log.debug(`Fetching asset folders with query: ${JSON.stringify(queryParam)}`, this.exportConfig.context);

    const onSuccess = ({ response: { items } }: any) => {
      log.debug(`Fetched ${items?.length || 0} asset folders`, this.exportConfig.context);
      if (!isEmpty(items)) {
        this.assetsFolder.push(...items);
        items.forEach((folder: any) => {
          this.progressManager?.tick(true, `folder: ${folder.name || folder.uid}`, null, PROCESS_NAMES.ASSET_FOLDERS);
        });
      }
    };

    const onReject = ({ error }: any) => {
      this.progressManager?.tick(
        false,
        'asset folder',
        error?.message || PROCESS_STATUS[PROCESS_NAMES.ASSET_FOLDERS].FAILED,
        PROCESS_NAMES.ASSET_FOLDERS,
      );
      handleAndLogError(error, { ...this.exportConfig.context });
    };

    return this.makeConcurrentCall({
      totalCount,
      apiParams: {
        queryParam,
        module: 'assets',
        reject: onReject,
        resolve: onSuccess,
      },
      module: 'assets folders',
      concurrencyLimit: this.assetConfig.fetchConcurrency,
    }).then(() => {
      if (!isEmpty(this.assetsFolder)) {
        const path = pResolve(this.assetsRootPath, 'folders.json');
        log.debug(`Writing asset folders to ${path}`, this.exportConfig.context);
        new FsUtility({ basePath: this.assetsRootPath }).writeFile(path, this.assetsFolder);
      }
      log.info(
        messageHandler.parse('ASSET_FOLDERS_EXPORT_COMPLETE', this.assetsFolder.length),
        this.exportConfig.context,
      );
    });
  }

  /**
   * @method getAssets
   * @param totalCount number
   * @returns Promise<void>
   */
  getAssets(totalCount: number | void): Promise<any | void> {
    if (!totalCount) return Promise.resolve();

    log.debug(`Fetching ${totalCount} assets...`, this.exportConfig.context);

    let fs: FsUtility;
    let metaHandler: ((array: any) => any) | undefined;

    const queryParam = {
      ...this.commonQueryParam,
      include_publish_details: true,
      include_asset_scan_status: true,
      except: { BASE: this.assetConfig.invalidKeys },
    };
    this.applyQueryFilters(queryParam, 'assets');

    if (this.assetConfig.includeVersionedAssets) {
      const customHandler = (array: Array<any>) => {
        const versionAssets: Array<any> = filter(array, ({ _version }: any) => _version > 1);
        log.debug(`Found ${versionAssets.length} versioned assets`, this.exportConfig.context);
        if (!isEmpty(versionAssets)) {
          this.versionedAssets.push(
            ...map(versionAssets, ({ uid, _version }: any) => ({
              [uid]: _version,
            })),
          );
        }
      };
      metaHandler = customHandler;
    }

    const onReject = ({ error }: any) => {
      this.progressManager?.tick(
        false,
        'asset',
        error?.message || PROCESS_STATUS[PROCESS_NAMES.ASSET_METADATA].FAILED,
        PROCESS_NAMES.ASSET_METADATA,
      );
      handleAndLogError(error, { ...this.exportConfig.context }, messageHandler.parse('ASSET_QUERY_FAILED'));
    };

    const onSuccess = ({ response: { items } }: any) => {
      log.debug(`Fetched ${items?.length || 0} assets`, this.exportConfig.context);
      if (!fs && !isEmpty(items)) {
        log.debug('Initializing FsUtility for writing assets metadata', this.exportConfig.context);
        fs = new FsUtility({
          metaHandler,
          moduleName: 'assets',
          indexFileName: this.assetConfig.fileName,
          basePath: this.assetsRootPath,
          chunkFileSize: this.assetConfig.chunkFileSize,
          metaPickKeys: merge(
            ['uid', 'url', 'filename', 'parent_uid', '_asset_scan_status'],
            this.assetConfig.assetsMetaKeys,
          ),
        });
      }
      if (!isEmpty(items)) {
        log.debug(`Writing ${items.length} assets into file`, this.exportConfig.context);
        fs?.writeIntoFile(items, { mapKeyVal: true });
        // Track progress for each asset with process name
        items.forEach((asset: any) => {
          this.progressManager?.tick(true, `asset: ${asset.filename || asset.uid}`, null, PROCESS_NAMES.ASSET_METADATA);
        });
      }
    };

    return this.makeConcurrentCall({
      module: 'assets',
      totalCount,
      apiParams: {
        queryParam,
        module: 'assets',
        reject: onReject,
        resolve: onSuccess,
      },
      concurrencyLimit: this.assetConfig.fetchConcurrency,
    }).then(() => {
      fs?.completeFile(true);
      log.info(messageHandler.parse('ASSET_METADATA_EXPORT_COMPLETE'), this.exportConfig.context);
    });
  }
  /**
   * @method getVersionedAssets
   * @returns Promise<any|void>
   */
  getVersionedAssets(): Promise<any | void> {
    log.debug('Preparing to fetch versioned assets...', this.exportConfig.context);

    let fs: FsUtility;

    const queryParam = {
      ...this.commonQueryParam,
      include_publish_details: true,
      include_asset_scan_status: true,
      except: { BASE: this.assetConfig.invalidKeys },
    };

    const versionedAssets = map(this.versionedAssets, (element) => {
      const batch = [];
      const [uid, version]: any = first(entries(element));

      for (let index = 1; index < version; index++) {
        batch.push({ [uid]: index });
      }

      return batch;
    }).flat();

    log.debug(`Prepared ${versionedAssets.length} versioned asset queries`, this.exportConfig.context);
    const apiBatches: Array<any> = chunk(versionedAssets, this.assetConfig.fetchConcurrency);

    const promisifyHandler: CustomPromiseHandler = (input: CustomPromiseHandlerInput) => {
      const { index, batchIndex, apiParams, isLastRequest } = input;
      const batch: Record<string, number> = apiBatches[batchIndex][index];
      const [uid, version]: any = first(entries(batch));

      log.debug(`Fetching versioned asset [UID: ${uid}, Version: ${version}]`, this.exportConfig.context);

      if (apiParams?.queryParam) {
        apiParams.uid = uid;
        apiParams.queryParam.version = version;
        return this.makeAPICall(apiParams, isLastRequest);
      }
      return Promise.resolve();
    };

    const onSuccess = ({ response }: any) => {
      if (!fs && !isEmpty(response)) {
        fs = new FsUtility({
          moduleName: 'assets',
          indexFileName: PATH_CONSTANTS.FILES.VERSIONED_ASSETS,
          chunkFileSize: this.assetConfig.chunkFileSize,
          basePath: pResolve(this.assetsRootPath, 'versions'),
          metaPickKeys: merge(
            ['uid', 'url', 'filename', '_version', 'parent_uid', '_asset_scan_status'],
            this.assetConfig.assetsMetaKeys,
          ),
        });
      }
      if (!isEmpty(response)) {
        log.debug(
          `Writing versioned asset: UID=${response.uid}, Version=${response._version}`,
          this.exportConfig.context,
        );
        fs?.writeIntoFile([response], { mapKeyVal: true, keyName: ['uid', '_version'] });
      }
    };

    const onReject = ({ error }: any) => {
      handleAndLogError(error, { ...this.exportConfig.context }, messageHandler.parse('ASSET_VERSIONED_QUERY_FAILED'));
    };

    return this.makeConcurrentCall(
      {
        apiBatches,
        apiParams: {
          queryParam,
          module: 'asset',
          reject: onReject,
          resolve: onSuccess,
        },
        module: 'versioned assets',
        totalCount: versionedAssets.length,
        concurrencyLimit: this.assetConfig.fetchConcurrency,
      },
      promisifyHandler,
    ).then(() => {
      fs?.completeFile(true);
      log.info(messageHandler.parse('ASSET_VERSIONED_METADATA_EXPORT_COMPLETE'), this.exportConfig.context);
    });
  }

  getAssetsCount(isDir = false): Promise<number | void> {
    const queryParam: any = {
      limit: 1,
      ...this.commonQueryParam,
      skip: 10 ** 100,
    };

    if (isDir) queryParam.query = { is_dir: true };

    log.debug(
      `Querying count of assets${isDir ? ' (folders only)' : ''} with params: ${JSON.stringify(queryParam)}`,
      this.exportConfig.context,
    );

    return this.stack
      .asset()
      .query(queryParam)
      .count()
      .then(({ assets }: any) => {
        log.debug(`Received asset count: ${assets}`, this.exportConfig.context);
        return assets;
      })
      .catch((error: Error) => {
        handleAndLogError(error, { ...this.exportConfig.context }, messageHandler.parse('ASSET_COUNT_QUERY_FAILED'));
      });
  }
  /**
   * @method downloadAssets
   * @returns Promise<any|void>
   */
  async downloadAssets(): Promise<any | void> {
    const fs: FsUtility = new FsUtility({
      fileExt: 'json',
      createDirIfNotExist: false,
      basePath: this.assetsRootPath,
    });

    log.debug('Reading asset metadata for download...', this.exportConfig.context);
    const assetsMetaData = fs.getPlainMeta();

    let listOfAssets = values(assetsMetaData).flat();

    if (this.assetConfig.includeVersionedAssets) {
      const versionedAssetsMetaData = fs.getPlainMeta(pResolve(this.assetsRootPath, 'versions', 'metadata.json'));
      listOfAssets.push(...values(versionedAssetsMetaData).flat());
    }

    listOfAssets = uniqBy(listOfAssets, 'url');
    log.debug(`Total unique assets to download: ${listOfAssets.length}`, this.exportConfig.context);

    const isNotClean = (asset: any) => this.assetConfig.blockingScanStatuses.includes(asset._asset_scan_status);
    const skippedAssets = filter(listOfAssets, isNotClean);
    listOfAssets = filter(listOfAssets, (asset: any) => !isNotClean(asset));

    if (!isEmpty(skippedAssets)) {
      for (const asset of skippedAssets) {
        log.warn(
          messageHandler.parse('ASSET_SCAN_SKIPPED', asset.filename, asset.uid, asset._asset_scan_status),
          this.exportConfig.context,
        );
      }
    }

    const apiBatches: Array<any> = chunk(listOfAssets, this.assetConfig.downloadLimit);
    const downloadedAssetsDirs = await getDirectories(pResolve(this.assetsRootPath, 'files'));

    const onSuccess = ({ response: { data }, additionalInfo }: any) => {
      const { asset } = additionalInfo;
      const assetFolderPath = pResolve(this.assetsRootPath, 'files', asset.uid);
      const assetFilePath = pResolve(assetFolderPath, asset.filename);

      log.debug(`Saving asset to: ${assetFilePath}`, this.exportConfig.context);

      if (!includes(downloadedAssetsDirs, asset.uid)) {
        fs.createFolderIfNotExist(assetFolderPath);
      }

      const assetWriterStream = createWriteStream(assetFilePath);
      assetWriterStream.on('error', (error) => {
        handleAndLogError(
          error,
          { ...this.exportConfig.context, uid: asset.uid, filename: asset.fileName },
          messageHandler.parse('ASSET_DOWNLOAD_FAILED', asset.filename, asset.uid),
        );
      });
      /**
       * NOTE if pipe not working as expected add the following code below to fix the issue
       * https://oramind.com/using-streams-efficiently-in-nodejs/
       * import * as stream from "stream";
       * import { promisify } from "util";
       * const finished = promisify(stream.finished);
       * await finished(assetWriterStream);
       */
      if (this.assetConfig.enableDownloadStatus) {
        const str = progress({
          time: 5000,
          length: data.headers['content-length'],
        });
        str.on('progress', function (progressData) {
          console.log(`${asset.filename}: ${Math.round(progressData.percentage)}%`);
        });
        data.pipe(str).pipe(assetWriterStream);
      } else {
        data.pipe(assetWriterStream);
      }
      const reportSaved = () => {
        this.progressManager?.tick(
          true,
          `Downloaded asset: ${asset.filename || asset.uid}`,
          null,
          PROCESS_NAMES.ASSET_DOWNLOADS,
        );
        log.success(
          messageHandler.parse('ASSET_DOWNLOAD_SUCCESS', asset.filename, asset.uid),
          this.exportConfig.context,
        );
      };

      if (!this.exportConfig.paceRequests) {
        reportSaved();
        return;
      }

      // Without a wait between batches, the next download starts only when this file is complete.
      return new Promise<void>((resolve) => {
        let failed = false;
        assetWriterStream.once('error', () => (failed = true)); // logged by the handler above
        assetWriterStream.once('close', () => {
          if (!failed) reportSaved();
          resolve();
        });
        data.once('error', (error: Error) => {
          // An interrupted download would otherwise leave a partial file that looks complete.
          failed = true;
          assetWriterStream.once('close', () => rmSync(assetFilePath, { force: true }));
          assetWriterStream.destroy();
          onReject({ error, additionalInfo });
        });
      });
    };

    const onReject = ({ error, additionalInfo }: any) => {
      const { asset } = additionalInfo;
      this.progressManager?.tick(
        false,
        `Failed to download asset: ${asset.filename || asset.uid}`,
        null,
        PROCESS_NAMES.ASSET_DOWNLOADS,
      );
      handleAndLogError(
        error,
        { ...this.exportConfig.context, uid: asset.uid, filename: asset.filename },
        messageHandler.parse('ASSET_DOWNLOAD_FAILED', asset.filename, asset.uid),
      );
    };

    const promisifyHandler: CustomPromiseHandler = (input: CustomPromiseHandlerInput) => {
      const { index, batchIndex } = input;
      const asset: any = apiBatches[batchIndex][index];
      const url = this.assetConfig.securedAssets
        ? `${asset.url}?authtoken=${configHandler.get('authtoken')}`
        : asset.url;
      log.debug(
        `Preparing to download asset: ${asset.filename} (UID: ${asset.uid}) from URL: ${asset.url}`,
        this.exportConfig.context,
      );
      let saved: Promise<void> | undefined;
      return this.makeAPICall({
        reject: onReject,
        resolve: (result) => {
          saved = onSuccess(result);
        },
        url: encodeURI(url),
        module: 'download-asset',
        additionalInfo: { asset },
      }).then(() => saved);
    };

    return this.makeConcurrentCall(
      {
        apiBatches,
        module: 'assets download',
        totalCount: listOfAssets.length,
        concurrencyLimit: this.assetConfig.downloadLimit,
      },
      promisifyHandler,
    ).then(() => {
      log.success(messageHandler.parse('ASSET_DOWNLOAD_COMPLETE'), this.exportConfig.context);
      if (!isEmpty(skippedAssets)) {
        log.warn(messageHandler.parse('ASSET_SCAN_SKIP_SUMMARY', skippedAssets.length), this.exportConfig.context);
      }
    });
  }
}
