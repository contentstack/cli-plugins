import { describe, it, beforeEach, afterEach } from 'mocha';
import { expect } from 'chai';
import { stub, SinonStub } from 'sinon';
import { cliux } from '@contentstack/cli-utilities';
import { MergeHandler } from '../../../src/branch/index';
import * as util from '../../../src/utils';
import * as mergeHelper from '../../../src/utils/merge-helper';
import * as createMergeScripts from '../../../src/utils/create-merge-scripts';

/**
 * Drives the real MergeHandler through its interactive menus.
 *
 * Only I/O is mocked: `cliux.inquire` (user answers), `executeMerge` (Contentstack API),
 * `writeFile` (summary export) and `generateMergeScripts` (script files). Every prompt the handler
 * issues must match the next expected prompt, so a navigation bug that asks something extra
 * (or acts twice) fails loudly instead of hanging.
 */

const PROMPT = {
  contentPreference: 'What content entries do you want to migrate?',
  execution: 'What would you like to do?',
  strategy: 'What merge strategy would you like to choose?',
  subOptions: 'What do you want to merge?',
  table: 'changes for merge',
};

type Answer = [promptMessage: string, answer: unknown];

const buildCompareData = () => ({
  content_types: {
    added: [{ status: 'added', title: 'Added CT', type: 'content_type', uid: 'added_ct' }],
    deleted: [],
    modified: [{ status: 'modified', title: 'Modified CT', type: 'content_type', uid: 'modified_ct' }],
  },
});

// Answers for a complete, valid walk-through that ends in the given execution action.
const preferBase = (executeAction: string): Answer[] => [
  [PROMPT.strategy, 'merge_prefer_base'],
  [PROMPT.subOptions, 'both'],
  [PROMPT.execution, executeAction],
];
const overwrite = (executeAction: string): Answer[] => [
  [PROMPT.strategy, 'overwrite_with_compare'],
  [PROMPT.execution, executeAction],
];
const custom = (executeAction: string): Answer[] => [
  [PROMPT.strategy, 'custom_preferences'],
  [PROMPT.table, ['merge_prefer_base', 'merge_prefer_compare']],
  [PROMPT.execution, executeAction],
];

describe('MergeHandler navigation', () => {
  let pending: Answer[];
  let prompts: string[];
  let inquireStub: SinonStub;
  let executeMergeStub: SinonStub;
  let writeFileStub: SinonStub;
  let generateScriptsStub: SinonStub;
  let stubs: SinonStub[];

  const createHandler = (overrides: Record<string, unknown> = {}) =>
    new MergeHandler({
      baseBranch: 'main',
      branchCompareData: buildCompareData(),
      compareBranch: 'dev',
      enableEntryExp: false,
      exportSummaryPath: '/mock/export',
      format: 'compact-text',
      host: 'api.contentstack.io',
      mergeComment: 'test merge',
      mergeSummary: undefined,
      noRevert: false,
      stackAPIKey: 'blt-mock',
      strategy: undefined,
      strategySubOption: undefined,
      ...overrides,
    } as any);

  const run = async (answers: Answer[], overrides: Record<string, unknown> = {}) => {
    pending = [...answers];
    await createHandler(overrides).start();
    expect(pending, 'every scripted answer must be consumed').to.deep.equal([]);
  };

  beforeEach(() => {
    prompts = [];
    pending = [];
    inquireStub = stub(cliux, 'inquire').callsFake(async (question: any) => {
      prompts.push(question.message);
      const next = pending.shift();
      if (!next) {
        throw new Error(`Unexpected prompt, no answer scripted: "${question.message}"`);
      }
      const [expectedMessage, answer] = next;
      if (!String(question.message).includes(expectedMessage)) {
        throw new Error(`Expected prompt "${expectedMessage}" but got "${question.message}"`);
      }
      return answer as any;
    });
    executeMergeStub = stub(mergeHelper, 'executeMerge').resolves({
      merge_details: { status: 'complete' },
      uid: 'merge-uid',
    });
    writeFileStub = stub(util, 'writeFile').resolves('done');
    generateScriptsStub = stub(createMergeScripts, 'generateMergeScripts').returns(undefined);
    stubs = [
      inquireStub,
      executeMergeStub,
      writeFileStub,
      generateScriptsStub,
      stub(cliux, 'print'),
      stub(cliux, 'success'),
      stub(cliux, 'error'),
      stub(cliux, 'loaderV2'),
      stub(process, 'exit').callsFake(((code?: number) => {
        throw new Error(`process.exit(${code}) called`);
      }) as any),
    ];
  });

  afterEach(() => {
    stubs.forEach((s) => s.restore());
  });

  const expectCalls = (counts: { export: number; merge: number; scripts: number }) => {
    expect(writeFileStub.callCount, 'summary exports').to.equal(counts.export);
    expect(executeMergeStub.callCount, 'merge executions').to.equal(counts.merge);
    expect(generateScriptsStub.callCount, 'script generations').to.equal(counts.scripts);
    const contentPreferencePrompts = prompts.filter((message) => message === PROMPT.contentPreference).length;
    expect(contentPreferencePrompts, 'script preference prompts').to.equal(counts.scripts);
  };

  describe('without navigation', () => {
    it('should export the summary and merge once, without scripts, when "Execute Merge" is selected', async () => {
      await run(preferBase('both'));
      expectCalls({ export: 1, merge: 1, scripts: 0 });
      expect(writeFileStub.firstCall.args[0]).to.equal('/mock/export/merge-summary.json');
      expect(writeFileStub.firstCall.args[1].requestPayload.default_merge_strategy).to.equal('merge_prefer_base');
    });

    it('should export the summary and merge once when the "execute" action is selected', async () => {
      await run(preferBase('execute'));
      expectCalls({ export: 1, merge: 1, scripts: 0 });
    });

    it('should only export the summary, never merge, when "Export Merge Summary" is selected', async () => {
      await run(preferBase('export'));
      expectCalls({ export: 1, merge: 0, scripts: 0 });
    });

    it('should merge once and generate scripts once for "Execute Merge and Generate Content Migration Scripts"', async () => {
      await run([...preferBase('merge_n_scripts'), [PROMPT.contentPreference, 'existing_new']]);
      expectCalls({ export: 0, merge: 1, scripts: 1 });
    });

    it('should export once and generate scripts once for "Export Summary and Generate Content Migration Scripts"', async () => {
      await run([...preferBase('summary_n_scripts'), [PROMPT.contentPreference, 'existing_new']]);
      expectCalls({ export: 1, merge: 0, scripts: 1 });
    });

    it('should not prompt at all when strategy, sub option and action come from flags', async () => {
      await run([], { executeOption: 'both', strategy: 'merge_prefer_base', strategySubOption: 'both' });
      expectCalls({ export: 1, merge: 1, scripts: 0 });
      expect(prompts).to.deep.equal([]);
    });
  });

  describe('Start Over', () => {
    const finalActions: Array<{ action: string; expected: { export: number; merge: number; scripts: number } }> = [
      { action: 'both', expected: { export: 1, merge: 1, scripts: 0 } },
      { action: 'export', expected: { export: 1, merge: 0, scripts: 0 } },
      { action: 'merge_n_scripts', expected: { export: 0, merge: 1, scripts: 1 } },
      { action: 'summary_n_scripts', expected: { export: 1, merge: 0, scripts: 1 } },
    ];

    for (const { action, expected } of finalActions) {
      it(`should run "${action}" exactly once when Start Over is chosen in the execution menu first`, async () => {
        const finalSteps: Answer[] = [...preferBase(action)];
        if (expected.scripts) finalSteps.push([PROMPT.contentPreference, 'existing_new']);

        await run([[PROMPT.strategy, 'merge_prefer_base'], [PROMPT.subOptions, 'both'], [PROMPT.execution, 'restart'], ...finalSteps]);

        expectCalls(expected);
      });
    }

    it('should merge once when Start Over is chosen in the execution menu for the overwrite strategy', async () => {
      await run([...overwrite('restart'), ...overwrite('both')]);
      expectCalls({ export: 1, merge: 1, scripts: 0 });
    });

    it('should merge once when Start Over is chosen in the execution menu for custom preferences', async () => {
      await run([...custom('restart'), ...custom('both')]);
      expectCalls({ export: 1, merge: 1, scripts: 0 });
    });

    it('should merge once when Start Over is chosen in the strategy sub options menu', async () => {
      await run([
        [PROMPT.strategy, 'merge_prefer_compare'],
        [PROMPT.subOptions, 'restart'],
        ...preferBase('both'),
      ]);
      expectCalls({ export: 1, merge: 1, scripts: 0 });
      expect(writeFileStub.firstCall.args[1].requestPayload.default_merge_strategy).to.equal('merge_prefer_base');
    });

    it('should export only once when Start Over is chosen in the sub options menu and export is selected', async () => {
      await run([[PROMPT.strategy, 'merge_prefer_base'], [PROMPT.subOptions, 'restart'], ...preferBase('export')]);
      expectCalls({ export: 1, merge: 0, scripts: 0 });
    });

    it('should act once after repeated Start Over across sub options and execution menus', async () => {
      await run([
        [PROMPT.strategy, 'merge_prefer_base'],
        [PROMPT.subOptions, 'restart'],
        [PROMPT.strategy, 'merge_prefer_compare'],
        [PROMPT.subOptions, 'new'],
        [PROMPT.execution, 'restart'],
        [PROMPT.strategy, 'overwrite_with_compare'],
        [PROMPT.execution, 'restart'],
        ...preferBase('both'),
      ]);
      expectCalls({ export: 1, merge: 1, scripts: 0 });
      expect(writeFileStub.firstCall.args[1].requestPayload.default_merge_strategy).to.equal('merge_prefer_base');
    });

    it('should not leak script generation into a later "Execute Merge" after Start Over', async () => {
      await run([...overwrite('restart'), ...overwrite('both')]);
      expect(prompts).to.not.include(PROMPT.contentPreference);
      expect(generateScriptsStub.callCount).to.equal(0);
    });

    it('should keep strategy provided by flag and still act once after Start Over', async () => {
      await run(
        [
          [PROMPT.execution, 'restart'],
          [PROMPT.execution, 'both'],
        ],
        { strategy: 'overwrite_with_compare' },
      );
      expectCalls({ export: 1, merge: 1, scripts: 0 });
    });
  });

  describe('Go Back', () => {
    it('should merge once after Go Back from the execution menu with overwrite strategy', async () => {
      await run([...overwrite('previous'), ...overwrite('both')]);
      expectCalls({ export: 1, merge: 1, scripts: 0 });
    });

    it('should merge once after Go Back from the execution menu with custom preferences', async () => {
      await run([...custom('previous'), ...custom('both')]);
      expectCalls({ export: 1, merge: 1, scripts: 0 });
    });

    it('should export only once after Go Back from the execution menu with overwrite strategy', async () => {
      await run([...overwrite('previous'), ...overwrite('export')]);
      expectCalls({ export: 1, merge: 0, scripts: 0 });
    });

    it('should generate scripts once after Go Back from the execution menu with custom preferences', async () => {
      await run([...custom('previous'), ...custom('merge_n_scripts'), [PROMPT.contentPreference, 'existing_new']]);
      expectCalls({ export: 0, merge: 1, scripts: 1 });
    });

    it('should return to the sub options menu after Go Back from the execution menu with a prefer strategy', async () => {
      await run([
        [PROMPT.strategy, 'merge_prefer_base'],
        [PROMPT.subOptions, 'both'],
        [PROMPT.execution, 'previous'],
        [PROMPT.subOptions, 'modified'],
        [PROMPT.execution, 'both'],
      ]);
      expectCalls({ export: 1, merge: 1, scripts: 0 });
      expect(writeFileStub.firstCall.args[1].requestPayload.default_merge_strategy).to.equal(
        'merge_modified_only_prefer_base',
      );
    });

    it('should return to the strategy menu after Go Back from the sub options menu', async () => {
      await run([
        [PROMPT.strategy, 'merge_prefer_base'],
        [PROMPT.subOptions, 'previous'],
        ...preferBase('both'),
      ]);
      expectCalls({ export: 1, merge: 1, scripts: 0 });
    });
  });
});
