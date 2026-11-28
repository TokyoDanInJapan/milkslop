import { afterEach, describe, expect, it, vi } from "vitest";
import { routeFiles, type IngestSink } from "../src/app/fileIngest.ts";

function sink() {
  return {
    onAddPresets: vi.fn<IngestSink["onAddPresets"]>(),
    onAddImages: vi.fn<IngestSink["onAddImages"]>(),
    onQueueFiles: vi.fn<IngestSink["onQueueFiles"]>(),
    notify: vi.fn<IngestSink["notify"]>(),
    setUrlBusy: vi.fn<IngestSink["setUrlBusy"]>(),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const bitmap = (id: number) => ({ width: id }) as ImageBitmap;

afterEach(() => vi.unstubAllGlobals());

describe("local file ingestion", () => {
  it("bounds preset reads, preserves input order and reports partial success", async () => {
    const target = sink();
    const reads = Array.from({ length: 18 }, () => deferred<string>());
    let active = 0;
    let maximum = 0;
    const files = reads.map((read, i) => ({
      name: `${i}.MILK`,
      type: "",
      text: vi.fn(async () => {
        maximum = Math.max(maximum, ++active);
        try {
          return await read.promise;
        } finally {
          active--;
        }
      }),
    }));
    const audio = new File([], "song.mp3", { type: "audio/mpeg" });
    const loading = routeFiles(
      [...(files as unknown as File[]), audio],
      target,
    );
    await settle();
    expect(active).toBe(8);
    expect(files[8]!.text).not.toHaveBeenCalled();
    for (let offset = 0; offset < reads.length; offset += 8) {
      for (let i = Math.min(offset + 8, reads.length) - 1; i >= offset; i--) {
        if (i === 3) reads[i]!.reject(new Error("unreadable"));
        else reads[i]!.resolve(`source:${i}`);
      }
      await settle();
    }
    await loading;
    expect(maximum).toBe(8);
    expect(target.onAddPresets).toHaveBeenCalledWith(
      files.flatMap((_, i) =>
        i === 3 ? [] : [{ name: String(i), source: `source:${i}` }],
      ),
    );
    expect(target.notify).toHaveBeenCalledWith(
      "Added 17 presets · 1 failed to read",
      2500,
    );
    expect(target.onQueueFiles).toHaveBeenCalledWith([audio]);
  });

  it("delivers ordered image batches before decoding the remaining files", async () => {
    const target = sink();
    const reads = Array.from({ length: 18 }, () => deferred<ImageBitmap>());
    const files = reads.map(
      (_, i) => new File([], `IMAGE${i}.PNG`, { type: "image/png" }),
    );
    let active = 0;
    let maximum = 0;
    const decode = vi.fn(async (file: File) => {
      maximum = Math.max(maximum, ++active);
      try {
        return await reads[files.indexOf(file)]!.promise;
      } finally {
        active--;
      }
    });
    vi.stubGlobal("createImageBitmap", decode);
    const batchCalls: number[] = [];
    target.onAddImages.mockImplementation(() => {
      batchCalls.push(decode.mock.calls.length);
    });
    const loading = routeFiles(files, target);
    await settle();
    expect(decode).toHaveBeenCalledTimes(8);
    for (let i = 7; i >= 0; i--) {
      if (i === 2) reads[i]!.reject(new Error("bad image"));
      else reads[i]!.resolve(bitmap(i));
    }
    await settle();
    expect(target.onAddImages).toHaveBeenCalledTimes(1);
    expect(batchCalls).toEqual([8]);
    expect(decode).toHaveBeenCalledTimes(16);
    for (let i = 15; i >= 8; i--) reads[i]!.resolve(bitmap(i));
    await settle();
    expect(target.onAddImages).toHaveBeenCalledTimes(2);
    expect(batchCalls).toEqual([8, 16]);
    reads[17]!.resolve(bitmap(17));
    reads[16]!.resolve(bitmap(16));
    await loading;
    expect(maximum).toBe(8);
    expect(target.onAddImages.mock.calls.flatMap(([batch]) => batch)).toEqual(
      files.flatMap((_, i) =>
        i === 2 ? [] : [{ name: `image${i}`, bitmap: bitmap(i) }],
      ),
    );
    expect(
      target.onAddImages.mock.calls.every(([batch]) => batch.length <= 8),
    ).toBe(true);
    expect(target.notify).toHaveBeenCalledWith(
      "Loaded 17 images · 1 failed to decode",
      2500,
    );
  });

  it("reports complete failures and still queues audio", async () => {
    const target = sink();
    const milk = {
      name: "bad.milk",
      type: "",
      text: () => {
        throw new Error("read");
      },
    } as unknown as File;
    vi.stubGlobal("createImageBitmap", () => {
      throw new Error("decode");
    });
    const image = new File([], "bad.png", { type: "image/png" });
    const audio = new File([], "song.ogg", { type: "audio/ogg" });
    await routeFiles([milk, image, audio], target);
    expect(target.onAddPresets).not.toHaveBeenCalled();
    expect(target.onAddImages).not.toHaveBeenCalled();
    expect(target.notify).toHaveBeenCalledWith(
      "Added 0 presets · 1 failed to read",
      2500,
    );
    expect(target.notify).toHaveBeenCalledWith(
      "Loaded 0 images · 1 failed to decode",
      2500,
    );
    expect(target.onQueueFiles).toHaveBeenCalledWith([audio]);
  });

  it("ignores empty drops and unsupported files", async () => {
    const target = sink();
    await routeFiles([], target);
    await routeFiles(
      [new File([], "readme.txt", { type: "text/plain" })],
      target,
    );
    expect(target.notify).not.toHaveBeenCalled();
    expect(target.onAddPresets).not.toHaveBeenCalled();
    expect(target.onAddImages).not.toHaveBeenCalled();
    expect(target.onQueueFiles).not.toHaveBeenCalled();
  });
});
