import { expect } from 'chai';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import sinon from 'sinon';
import { FsUtility } from '@contentstack/cli-utilities';
import ExportAssets from '../../../../src/export/modules/assets';
import EntriesExport from '../../../../src/export/modules/entries';
import { ReadAhead } from '../../../../src/utils/read-ahead';

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function exportConfig(exportDir: string): any {
  return {
    paceRequests: true,
    apiKey: 'key',
    exportDir,
    context: {},
    region: {},
    master_locale: { code: 'en-us' },
    fetchConcurrency: 3,
    modules: {
      assets: { dirName: 'assets', downloadLimit: 2, fetchConcurrency: 2, blockingScanStatuses: [] },
      entries: { dirName: 'entries', limit: 100, invalidKeys: [], chunkFileSize: 1, exportVersions: false },
      locales: { dirName: 'locales', fileName: 'locales.json' },
      content_types: { dirName: 'content_types' },
      personalize: { baseURL: {}, dirName: 'personalize', projects: { dirName: 'projects', fileName: 'projects.json' } },
    },
  };
}

describe('Export with a request pacer', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'csdx-export-'));
  });

  afterEach(() => {
    sinon.restore();
    rmSync(dir, { recursive: true, force: true });
  });

  describe('ReadAhead', () => {
    it('keeps a few pages loading and hands them out by key', async () => {
      const started: number[] = [];
      const pages = [0, 1, 2, 3, 4].map((page) => ({
        key: `p${page}`,
        load: async () => {
          started.push(page);
          return page;
        },
      }));
      const ahead = new ReadAhead(pages, 2);
      expect(started).to.deep.equal([0, 1]);
      expect(await ahead.take('p0')).to.equal(0);
      expect(started).to.deep.equal([0, 1, 2]);
      expect(ahead.take('unknown')).to.equal(undefined);
    });

    it('gives a failure to whoever takes the page', async () => {
      const ahead = new ReadAhead([{ key: 'a', load: () => Promise.reject(new Error('refused')) }], 1);
      await pause(1);
      const error = await ahead.take('a')!.catch((reason) => reason);
      expect(error.message).to.equal('refused');
    });
  });

  describe('makeConcurrentCall', () => {
    it('requests every page once without waiting between batches', async () => {
      const skips: number[] = [];
      const find = async (skip: number) => {
        skips.push(skip);
        await pause(1);
        return { items: [] as any[] };
      };
      const client: any = { asset: () => ({ query: ({ skip }: any) => ({ find: () => find(skip) }) }) };
      const assets = new ExportAssets({ exportConfig: exportConfig(dir), stackAPIClient: client, moduleName: 'assets' } as any);
      const start = Date.now();
      await assets.makeConcurrentCall({
        module: 'assets',
        totalCount: 950,
        concurrencyLimit: 3,
        apiParams: { module: 'assets', queryParam: {}, resolve: () => undefined, reject: () => undefined },
      });
      expect(skips).to.deep.equal([0, 100, 200, 300, 400, 500, 600, 700, 800, 900]);
      expect(Date.now() - start).to.be.lessThan(1000);
    });

    it('returns when there is nothing to do', async () => {
      const assets = new ExportAssets({ exportConfig: exportConfig(dir), stackAPIClient: {}, moduleName: 'assets' } as any);
      await assets.makeConcurrentCall({ module: 'assets', totalCount: 0, concurrencyLimit: 3 });
    });
  });

  describe('downloadAssets', () => {
    it('waits for files to be written and removes the ones that broke off', async () => {
      const list = ['good', 'broken', 'last'].map((uid) => ({ uid, filename: `${uid}.bin`, url: `https://x.io/${uid}` }));
      sinon.stub(FsUtility.prototype, 'getPlainMeta').returns({ file: list } as any);
      const download = async ({ url }: any) => {
        const data = new PassThrough();
        data.write('first ');
        setTimeout(() => (url.endsWith('broken') ? data.destroy(new Error('aborted')) : data.end('second')), 10);
        return { data };
      };
      const client: any = { asset: () => ({ download }) };
      const assets = new ExportAssets({ exportConfig: exportConfig(dir), stackAPIClient: client, moduleName: 'assets' } as any);
      const tick = sinon.stub();
      (assets as any).progressManager = { tick };
      (assets as any).assetsRootPath = join(dir, 'assets');

      await assets.downloadAssets();

      for (const uid of ['good', 'last']) {
        expect(readFileSync(join(dir, 'assets/files', uid, `${uid}.bin`), 'utf8')).to.equal('first second');
      }
      expect(existsSync(join(dir, 'assets/files/broken/broken.bin'))).to.equal(false);
      expect(tick.args.map(([ok]) => ok).sort()).to.deep.equal([false, true, true]);
    });
  });

  describe('entries', () => {
    const counts: Record<string, number> = { 'a:en-us': 250, 'b:en-us': 0, 'c:en-us': 2 };

    function build(requests: any[], failFor?: string) {
      const client: any = {
        contentType: (contentType: string) => ({
          entry: () => ({
            query: (query: any) => ({
              find: async () => {
                requests.push([contentType, query.skip, query.limit]);
                if (failFor === contentType) throw new Error('refused');
                const count = counts[`${contentType}:${query.locale}`];
                const length = Math.max(0, Math.min(query.limit, count - query.skip));
                return { count, items: Array.from({ length }, (_, i) => ({ uid: `${contentType}${query.skip + i}` })) };
              },
            }),
          }),
        }),
      };
      return new EntriesExport({ exportConfig: exportConfig(dir), stackAPIClient: client, moduleName: 'entries' } as any);
    }

    it('reuses the pages it counted with and reads the others ahead', async () => {
      const requests: any[] = [];
      const entries: any = build(requests);
      const options = ['a', 'b', 'c'].map((contentType) => ({ contentType, locale: 'en-us' }));

      expect(await entries.getTotalEntriesCount(options)).to.equal(252);
      entries.startReadAhead(options);
      for (const option of options) await entries.getEntries(option);

      expect(requests.map(([type, skip]) => `${type}${skip}`)).to.deep.equal(['a0', 'b0', 'c0', 'a100', 'a200', 'b0']);
    });

    it('does not take a failed count for an empty content type', async () => {
      const entries: any = build([], 'c');
      await entries.getTotalEntriesCount([{ contentType: 'c', locale: 'en-us' }]);
      expect(entries.entryCounts.size).to.equal(0);
    });
  });
});
