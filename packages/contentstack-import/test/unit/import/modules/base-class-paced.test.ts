import { expect } from 'chai';
import BaseClass from '../../../../src/import/modules/base-class';

class TestModule extends BaseClass {}

describe('BaseClass makeConcurrentCall with a request pacer', () => {
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const items = Array.from({ length: 12 }, (_, i) => ({ uid: `item${i}` }));

  function build(): BaseClass {
    return new TestModule({
      importConfig: { paceRequests: true, fetchConcurrency: 5, context: {}, modules: { assets: {} } } as any,
      stackAPIClient: {} as any,
    });
  }

  it('starts items in order, keeps to the concurrency limit and does not wait between batches', async () => {
    const seen: any[] = [];
    let running = 0;
    let peak = 0;
    const start = Date.now();
    await build().makeConcurrentCall({ apiContent: items, processName: 'test', concurrencyLimit: 3 }, async (call) => {
      seen.push(call);
      peak = Math.max(peak, ++running);
      await pause(5);
      running -= 1;
    });
    expect(seen.map(({ element }) => element)).to.deep.equal(items);
    expect(seen.map(({ index }) => index)).to.deep.equal([0, 1, 2, 0, 1, 2, 0, 1, 2, 0, 1, 2]);
    expect(seen.map(({ batchIndex }) => batchIndex)).to.deep.equal([0, 0, 0, 1, 1, 1, 2, 2, 2, 3, 3, 3]);
    expect(seen.map(({ isLastRequest }) => isLastRequest)).to.deep.equal(items.map((_, i) => i === 11));
    expect(peak).to.equal(3);
    expect(Date.now() - start).to.be.lessThan(1000);
  });

  it('runs strictly one at a time when the limit is 1', async () => {
    const order: string[] = [];
    await build().makeConcurrentCall(
      { apiContent: items.slice(0, 3), processName: 'test', concurrencyLimit: 1 },
      async ({ element }) => {
        order.push(`start ${element.uid}`);
        await pause(2);
        order.push(`end ${element.uid}`);
      },
    );
    expect(order).to.deep.equal(items.slice(0, 3).flatMap(({ uid }) => [`start ${uid}`, `end ${uid}`]));
  });

  it('continues after a failing item', async () => {
    let calls = 0;
    await build().makeConcurrentCall({ apiContent: items, processName: 'test' }, async () => {
      calls += 1;
      throw new Error('refused');
    });
    expect(calls).to.equal(12);
  });

  it('finishes when there is nothing to do', async () => {
    await build().makeConcurrentCall({ apiContent: [], processName: 'test' });
  });
});
