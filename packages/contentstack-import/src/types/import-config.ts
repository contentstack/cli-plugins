import { FeatureStatus } from '@contentstack/cli-utilities';
import { Context, Modules, Region } from '.';
import DefaultConfig from './default-config';

export interface ExternalConfig {
  source_stack?: string;
  data: string;
  fetchConcurrency: number;
  writeConcurrency: number;
  email?: string;
  password?: string;
}

export default interface ImportConfig extends DefaultConfig, ExternalConfig {
  authenticationMethod?: string;
  skipAssetsPublish?: boolean;
  skipEntriesPublish?: boolean;
  skipTaxonomyPublish?: boolean;
  cliLogsPath: string;
  assetScanningEnabled?: boolean;
  canCreatePrivateApp: boolean;
  contentDir: string;
  data: string;
  management_token?: string;
  apiKey: string;
  forceStopMarketplaceAppsPrompt: boolean;
  skipPrivateAppRecreationIfExist: boolean;
  auth_token?: string;
  branchName?: string;
  securedAssets?: boolean;
  contentTypes?: string[];
  branches?: branch[];
  branchEnabled?: boolean;
  branchAlias?: string;
  moduleName?: Modules;
  master_locale: masterLocale;
  headers?: {
    api_key: string;
    access_token?: string;
    authtoken?: string;
    'X-User-Agent': string;
  };
  access_token?: string;
  isAuthenticated?: boolean;
  importWebhookStatus?: string;
  target_stack?: string;
  singleModuleImport?: boolean;
  useBackedupDir?: string;
  masterLocale: masterLocale;
  backupDir: string;
  backupConcurrency?: number;
  authtoken?: string;
  destinationStackName?: string;
  org_uid?: string;
  replaceExisting?: boolean;
  skipExisting?: boolean;
  skipAudit?: boolean;
  stackName?: string;
  region: Region;
  personalizeProjectName?: string;
  'exclude-global-modules': false;
  context: Context;
  csAssetsUrl?: string;
  csAssetsEnabled?: boolean;

  planStatus?: Record<string, FeatureStatus>;
  /** Requests are spaced by the core's request pacer, so batches need no fixed wait. Set to false to go back to batches. */
  paceRequests?: boolean;
}

type branch = {
  uid: string;
  source: string;
};

type masterLocale = {
  code: string;
};
