/** Bounded asynchronous work with ordered, incremental results. */

/**
 * Map items in batches, yielding settled results in input order. Each batch
 * finishes before the next starts, bounding both active work and buffered
 * results. Rejections (including synchronous throws) occupy their own slots.
 *
 * @param items - Items to process in order.
 * @param concurrency - Positive integer maximum batch size.
 * @param map - Work to perform for each item.
 */
export async function* mapBatches<T, R>(
  items: readonly T[],
  concurrency: number,
  map: (item: T) => R | Promise<R>,
): AsyncGenerator<PromiseSettledResult<R>[]> {
  if (!Number.isSafeInteger(concurrency) || concurrency <= 0)
    throw new RangeError("Concurrency must be a positive integer");
  for (let offset = 0; offset < items.length; offset += concurrency) {
    yield await Promise.allSettled(
      items
        .slice(offset, offset + concurrency)
        .map((item) => Promise.resolve().then(() => map(item))),
    );
  }
}
