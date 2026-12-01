import { cliux, getChalk } from '@contentstack/cli-utilities';
import forEach from 'lodash/forEach';
import os from 'os';
import path from 'path';

import { MergeInputOptions, MergeSummary } from '../interfaces';
import {
  askExportMergeSummaryPath,
  askMergeComment,
  displayMergeSummary,
  executeMerge,
  generateMergeScripts,
  prepareMergeRequestPayload,
  selectContentMergeCustomPreferences,
  selectContentMergePreference,
  selectCustomPreferences,
  selectMergeExecution,
  selectMergeStrategy,
  selectMergeStrategySubOptions,
  writeFile,
} from '../utils';

export default class MergeHandler {
  private branchCompareData: any;
  private displayFormat: string;
  private enableEntryExp: boolean;
  private executeOption?: string;
  private exportSummaryPath: string;
  private host: string;
  private mergeSettings: any;
  private mergeSummary: MergeSummary;
  private stackAPIKey: string;
  private strategy: string;
  private strategySubOption?: string;
  private userInputs: MergeInputOptions;

  constructor(options: MergeInputOptions) {
    this.stackAPIKey = options.stackAPIKey;
    this.strategy = options.strategy;
    this.strategySubOption = options.strategySubOption;
    this.executeOption = options.executeOption;
    this.branchCompareData = options.branchCompareData;
    this.displayFormat = options.format;
    this.exportSummaryPath = options.exportSummaryPath || path.resolve(process.cwd());
    this.mergeSummary = options.mergeSummary;
    this.userInputs = options;
    this.mergeSettings = {
      baseBranch: options.baseBranch,
      compareBranch: options.compareBranch,
      mergeComment: options.mergeComment,
      mergeContent: {},
      noRevert: options.noRevert,
    };
    this.host = options.host;
    this.enableEntryExp = options.enableEntryExp;
  }

  /**
   * Checks whether the selection of modules in the compare branch data is empty.
   *
   * This method evaluates the branch compare data and determines if there are any changes
   * (added, modified, or deleted) in the modules based on the merge strategy defined in the
   * merge settings. It categorizes the status of each module as either existing and empty or
   * not empty.
   *
   * @returns An object containing:
   * - `allEmpty`: A boolean indicating whether all modules are either non-existent or empty.
   * - `moduleStatus`: A record mapping module types (`contentType` and `globalField`) to their
   *   respective statuses, which include:
   *   - `exists`: A boolean indicating whether the module exists in the branch comparison data.
   *   - `empty`: A boolean indicating whether the module has no changes (added, modified, or deleted).
   */
  checkEmptySelection(): {
    allEmpty: boolean;
    moduleStatus: Record<string, { empty: boolean; exists: boolean }>;
  } {
    const strategy = this.mergeSettings.strategy;

    const useMergeContent = new Set(['custom_preferences', 'ignore']);
    const modifiedOnlyStrategies = new Set(['merge_modified_only_prefer_base', 'merge_modified_only_prefer_compare']);
    const addedOnlyStrategies = new Set(['merge_new_only']);

    const moduleStatus: Record<string, { empty: boolean; exists: boolean }> = {
      contentType: { empty: true, exists: false },
      globalField: { empty: true, exists: false },
    };

    for (const module in this.branchCompareData) {
      const content = useMergeContent.has(strategy)
        ? this.mergeSettings.mergeContent[module]
        : this.branchCompareData[module];

      if (!content) continue;

      const isGlobalField = module === 'global_fields';
      const type = isGlobalField ? 'globalField' : 'contentType';
      moduleStatus[type].exists = true;

      let hasChanges = false;
      if (modifiedOnlyStrategies.has(strategy)) {
        hasChanges = Array.isArray(content.modified) && content.modified.length > 0;
      } else if (addedOnlyStrategies.has(strategy)) {
        hasChanges = Array.isArray(content.added) && content.added.length > 0;
      } else {
        hasChanges =
          (Array.isArray(content.modified) && content.modified.length > 0) ||
          (Array.isArray(content.added) && content.added.length > 0) ||
          (Array.isArray(content.deleted) && content.deleted.length > 0);
      }

      if (hasChanges) {
        moduleStatus[type].empty = false;
      }
    }

    const allEmpty = Object.values(moduleStatus).every((status) => !status.exists || status.empty);

    return { allEmpty, moduleStatus };
  }

  async collectMergeSettings() {
    if (!this.strategy) {
      this.strategy = await selectMergeStrategy();
    }
    if (
      !this.strategySubOption &&
      this.strategy !== 'custom_preferences' &&
      this.strategy !== 'overwrite_with_compare'
    ) {
      const strategyResponse = await selectMergeStrategySubOptions();
      if (strategyResponse === 'previous') {
        this.strategy = null;
        return await this.collectMergeSettings();
      } else if (strategyResponse === 'restart') {
        return await this.restartMergeProcess();
      } else {
        this.strategySubOption = strategyResponse;
      }
    }
    if (this.strategy === 'custom_preferences') {
      this.mergeSettings.itemMergeStrategies = [];
      for (const module in this.branchCompareData) {
        this.mergeSettings.mergeContent[module] = {
          added: [],
          deleted: [],
          modified: [],
        };
        const selectedItems = await selectCustomPreferences(module, this.branchCompareData[module]);
        if (selectedItems?.length) {
          forEach(selectedItems, (item) => {
            this.mergeSettings.mergeContent[module][item.status].push(item.value);
            this.mergeSettings.itemMergeStrategies.push(item.value);
          });
          this.mergeSettings.strategy = 'ignore';
        }
      }
    } else if (this.strategy === 'merge_prefer_base') {
      if (this.strategySubOption === 'new') {
        this.mergeSettings.strategy = 'merge_new_only';
      } else if (this.strategySubOption === 'modified') {
        this.mergeSettings.strategy = 'merge_modified_only_prefer_base';
      } else if (this.strategySubOption === 'both') {
        this.mergeSettings.strategy = 'merge_prefer_base';
      }
    } else if (this.strategy === 'merge_prefer_compare') {
      if (this.strategySubOption === 'new') {
        this.mergeSettings.strategy = 'merge_new_only';
      } else if (this.strategySubOption === 'modified') {
        this.mergeSettings.strategy = 'merge_modified_only_prefer_compare';
      } else if (this.strategySubOption === 'both') {
        this.mergeSettings.strategy = 'merge_prefer_compare';
      }
    } else if (this.strategy === 'overwrite_with_compare') {
      this.mergeSettings.strategy = 'overwrite_with_compare';
    }

    const { allEmpty, moduleStatus } = this.checkEmptySelection();
    const strategyName = this.mergeSettings.strategy;

    if (allEmpty) {
      cliux.print(getChalk().red(`No items selected according to the '${strategyName}' strategy.`));
      process.exit(1);
    }

    for (const [type, { empty, exists }] of Object.entries(moduleStatus)) {
      if (exists && empty) {
        const readable = type === 'contentType' ? 'Content Types' : 'Global fields';
        cliux.print('\n');
        cliux.print(getChalk().yellow(`Note: No ${readable} selected according to the '${strategyName}' strategy.`));
      }
    }

    this.displayMergeSummary();

    if (!this.executeOption) {
      const executionResponse = await selectMergeExecution();
      if (executionResponse === 'previous') {
        if (this.strategy !== 'custom_preferences' && this.strategy !== 'overwrite_with_compare') {
          this.strategySubOption = null;
          return await this.collectMergeSettings();
        } else {
          return await this.restartMergeProcess();
        }
      } else if (executionResponse === 'restart') {
        return await this.restartMergeProcess();
      } else {
        this.executeOption = executionResponse;
      }
    }
  }

  displayMergeSummary() {
    if (this.mergeSettings.strategy !== 'ignore') {
      for (const module in this.branchCompareData) {
        this.mergeSettings.mergeContent[module] = {};
        this.filterBranchCompareData(module, this.branchCompareData[module]);
      }
    }
    displayMergeSummary({
      compareData: this.mergeSettings.mergeContent,
      format: this.displayFormat,
    });
  }

  async executeEntryExpFlow(mergeJobUID: string, mergePayload) {
    const { mergeContent } = this.mergeSettings;
    const mergePreference = await selectContentMergePreference();

    const updateEntryMergeStrategy = (items, mergeStrategy) => {
      items &&
        items.forEach((item) => {
          item.entry_merge_strategy = mergeStrategy;
        });
    };

    const mergePreferencesMap = {
      ask_preference: 'custom',
      existing: 'merge_existing',
      existing_new: 'merge_existing_new',
      new: 'merge_new',
    };
    const selectedMergePreference = mergePreferencesMap[mergePreference];

    if (selectedMergePreference) {
      if (selectedMergePreference === 'custom') {
        const selectedMergeItems = await selectContentMergeCustomPreferences(mergeContent.content_types);
        mergeContent.content_types = {
          added: [],
          deleted: [],
          modified: [],
        };

        selectedMergeItems?.forEach((item) => {
          mergeContent.content_types[item.status].push(item.value);
        });
      } else {
        updateEntryMergeStrategy(mergeContent.content_types.added, selectedMergePreference);
        updateEntryMergeStrategy(mergeContent.content_types.modified, selectedMergePreference);
      }
    } else {
      cliux.error(`error: Invalid preference ${mergePreference}`);
      process.exit(1);
    }

    const scriptFolderPath = generateMergeScripts(mergeContent.content_types, mergeJobUID);

    if (scriptFolderPath !== undefined) {
      cliux.success(`\nSuccess! We have generated entry migration files in the folder ${scriptFolderPath}`);
      cliux.print(
        '\nWARNING!!! Migration is not intended to be run more than once. Migrated(entries/assets) will be duplicated if run more than once',
        { color: 'yellow' },
      );

      let migrationCommand: string;
      if (os.platform() === 'win32') {
        migrationCommand = `csdx cm:stacks:migration --multiple --file-path ./${scriptFolderPath} --config compare-branch:${mergePayload.compare_branch} file-path:./${scriptFolderPath} --branch ${mergePayload.base_branch} --stack-api-key ${this.stackAPIKey}`;
      } else {
        migrationCommand = `csdx cm:stacks:migration --multiple --file-path ./${scriptFolderPath} --config {compare-branch:${mergePayload.compare_branch},file-path:./${scriptFolderPath}} --branch ${mergePayload.base_branch} --stack-api-key ${this.stackAPIKey}`;
      }

      cliux.print(
        `\nKindly follow the steps in the guide "https://www.contentstack.com/docs/developers/cli/entry-migration" to update the migration scripts, and then run the command:\n\n${migrationCommand}`,
        { color: 'blue' },
      );
    }
  }

  /**
   * Executes the merge operation with improved polling.
   * Handles polling timeout gracefully by returning merge UID for later status checking.
   * If enableEntryExp is true and merge is complete, generates scripts.
   *
   * @param mergePayload - Merge request payload with branch info
   */
  async executeMerge(mergePayload) {
    let spinner;
    try {
      if (!this.mergeSettings.mergeComment) {
        this.mergeSettings.mergeComment = await askMergeComment();
        mergePayload.merge_comment = this.mergeSettings.mergeComment;
      }

      spinner = cliux.loaderV2('Merging the changes...');
      const mergeResponse = await executeMerge(this.stackAPIKey, mergePayload, this.host);
      cliux.loaderV2('', spinner);

      if (mergeResponse?.merge_details?.status === 'complete') {
        cliux.success(`Merged the changes successfully. Merge UID: ${mergeResponse.uid}`);

        if (this.enableEntryExp) {
          await this.executeEntryExpFlow(mergeResponse.uid, mergePayload);
        }
      } else if (mergeResponse?.statusUnknown) {
        // The merge was accepted, but its status could not be read. It may still complete in the
        // background, so do not report a failure; give the user the UID to check it.
        cliux.success(`Merge job submitted. Merge UID: ${mergeResponse.uid}`);
        cliux.print(`\nCould not confirm the merge status yet: ${mergeResponse.reason}.`, { color: 'yellow' });
        cliux.print('The merge may still be processing in the background. Check its status using:', { color: 'grey' });
        cliux.print(`  csdx cm:branches:merge-status -k ${this.stackAPIKey} --merge-uid ${mergeResponse.uid}`, {
          color: 'cyan',
        });
      } else if (mergeResponse?.pollingTimeout) {
        cliux.success(`Merge job initiated successfully. Merge UID: ${mergeResponse.uid}`);
        cliux.print('\n⏱  The merge is still processing in the background...', { color: 'yellow' });
        cliux.print('\nCheck status later using:', { color: 'grey' });
        cliux.print(`  csdx cm:branches:merge-status -k ${this.stackAPIKey} --merge-uid ${mergeResponse.uid}`, {
          color: 'cyan',
        });
      }
    } catch (error) {
      cliux.loaderV2('', spinner);
      cliux.error('Failed to merge the changes', error.message || error);
    }
  }

  async exportSummary(mergePayload) {
    if (!this.exportSummaryPath) {
      this.exportSummaryPath = await askExportMergeSummaryPath();
    }
    const summary: MergeSummary = {
      requestPayload: mergePayload,
    };
    await writeFile(path.join(this.exportSummaryPath, 'merge-summary.json'), summary);
    cliux.success('Exported the summary successfully');

    if (this.enableEntryExp) {
      await this.executeEntryExpFlow(this.stackAPIKey, mergePayload);
    }
  }

  filterBranchCompareData(module, moduleBranchCompareData) {
    const { mergeContent, strategy } = this.mergeSettings;
    switch (strategy) {
      case 'merge_prefer_base':
        mergeContent[module].added = moduleBranchCompareData.added;
        mergeContent[module].modified = moduleBranchCompareData.modified;
        mergeContent[module].deleted = moduleBranchCompareData.deleted;
        break;
      case 'merge_prefer_compare':
        mergeContent[module].added = moduleBranchCompareData.added;
        mergeContent[module].modified = moduleBranchCompareData.modified;
        mergeContent[module].deleted = moduleBranchCompareData.deleted;
        break;
      case 'merge_new_only':
        mergeContent[module].added = moduleBranchCompareData.added;
        break;
      case 'merge_modified_only_prefer_base':
        mergeContent[module].modified = moduleBranchCompareData.modified;
        break;
      case 'merge_modified_only_prefer_compare':
        mergeContent[module].modified = moduleBranchCompareData.modified;
        break;
      case 'overwrite_with_compare':
        mergeContent[module].added = moduleBranchCompareData.added;
        mergeContent[module].modified = moduleBranchCompareData.modified;
        mergeContent[module].deleted = moduleBranchCompareData.deleted;
        break;
      default:
        cliux.error(`Error: Invalid strategy '${strategy}'`);
        process.exit(1);
    }
  }

  loadMergeSettings() {
    this.mergeSettings.baseBranch = this.mergeSummary.requestPayload.base_branch;
    this.mergeSettings.compareBranch = this.mergeSummary.requestPayload.compare_branch;
    this.mergeSettings.strategy = this.mergeSummary.requestPayload.default_merge_strategy;
    this.mergeSettings.itemMergeStrategies = this.mergeSummary.requestPayload.item_merge_strategies;
    this.mergeSettings.noRevert = this.mergeSummary.requestPayload.no_revert;
    this.mergeSettings.mergeComment = this.mergeSummary.requestPayload.merge_comment;
  }

  async restartMergeProcess() {
    if (!this.userInputs.strategy) {
      this.strategy = null;
    }
    if (!this.userInputs.strategySubOption) {
      this.strategySubOption = null;
    }
    if (!this.userInputs.executeOption) {
      this.executeOption = null;
    }
    this.mergeSettings.strategy = null;
    this.mergeSettings.itemMergeStrategies = [];

    // Only ask the questions again. Calling start() here would leave the first start() waiting on
    // the stack, and it would run the selected action (and the merge) a second time (DX-33747).
    return await this.collectMergeSettings();
  }

  async start() {
    if (this.mergeSummary) {
      this.loadMergeSettings();
      await this.displayMergeSummary();
      return await this.executeMerge(this.mergeSummary.requestPayload);
    }
    await this.collectMergeSettings();
    const mergePayload = prepareMergeRequestPayload(this.mergeSettings);
    if (this.executeOption === 'execute') {
      await this.exportSummary(mergePayload);
      await this.executeMerge(mergePayload);
    } else if (this.executeOption === 'export') {
      await this.exportSummary(mergePayload);
    } else if (this.executeOption === 'merge_n_scripts') {
      this.enableEntryExp = true;
      await this.executeMerge(mergePayload);
    } else if (this.executeOption === 'summary_n_scripts') {
      this.enableEntryExp = true;
      await this.exportSummary(mergePayload);
    } else {
      await this.exportSummary(mergePayload);
      await this.executeMerge(mergePayload);
    }
  }
}
