import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { AudioEngine } from "../src/audio/AudioEngine.ts";
import { MusicQueue, type MusicQueueHost } from "../src/app/MusicQueue.ts";

/** Minimal stand-in for the HTMLAudioElement a queue drives. */
class FakeAudio {
  src = "blob:fake";
  loop = false;
  paused = false;
  currentTime = 0;
  duration = 100;
  playCount = 0;
  onended: (() => void) | null = null;
  onplay: (() => void) | null = null;
  onpause: (() => void) | null = null;
  play(): Promise<void> {
    this.playCount++;
    this.paused = false;
    this.onplay?.();
    return Promise.resolve();
  }
  pause(): void {
    this.paused = true;
    this.onpause?.();
  }
}

const file = (name: string): File => ({ name }) as File;

interface Harness {
  queue: MusicQueue;
  host: MusicQueueHost;
  opened: string[];
  elements: FakeAudio[];
  events: string[];
  /** Wait for the in-flight playAt() promise chain to settle. */
  settle: () => Promise<void>;
}

function harness(opts: { failOn?: string; failFirst?: boolean } = {}): Harness {
  const opened: string[] = [];
  const elements: FakeAudio[] = [];
  const events: string[] = [];
  let firstOpen = true;
  const host: MusicQueueHost = {
    open: (f) => {
      opened.push(f.name);
      const failNow = opts.failFirst && firstOpen;
      firstOpen = false;
      if (opts.failOn === f.name || failNow)
        return Promise.reject(new Error("boom"));
      const el = new FakeAudio();
      elements.push(el);
      return Promise.resolve(el as unknown as HTMLAudioElement);
    },
    onChange: () => events.push("change"),
    onPlayingChange: (p) => events.push(`playing:${p}`),
    onTrackChange: (n) => events.push(`track:${n}`),
    onEmpty: () => events.push("empty"),
    onError: (m) => events.push(`error:${m}`),
  };
  return {
    queue: new MusicQueue(host),
    host,
    opened,
    elements,
    events,
    settle: () => new Promise<void>((r) => setTimeout(r, 0)),
  };
}

describe("MusicQueue ordering", () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });

  it("starts playback when files are added to an empty queue", async () => {
    h.queue.add([file("a.mp3"), file("b.mp3")]);
    await h.settle();
    expect(h.queue.length).toBe(2);
    expect(h.queue.currentIndex).toBe(0);
    expect(h.opened).toEqual(["a.mp3"]);
  });

  it("appends without interrupting the current track", async () => {
    h.queue.add([file("a.mp3")]);
    await h.settle();
    h.queue.add([file("b.mp3")]);
    await h.settle();
    expect(h.queue.currentIndex).toBe(0);
    expect(h.opened).toEqual(["a.mp3"]); // b was queued, not played
  });

  it("ignores an empty add", () => {
    h.queue.add([]);
    expect(h.queue.length).toBe(0);
    expect(h.opened).toEqual([]);
  });

  it("wraps forward and backward", async () => {
    h.queue.add([file("a"), file("b"), file("c")]);
    await h.settle();
    h.queue.prev();
    await h.settle();
    expect(h.queue.currentIndex).toBe(2); // 0 → wraps to last
    h.queue.next();
    await h.settle();
    expect(h.queue.currentIndex).toBe(0); // last → wraps to first
  });

  it("next/prev are no-ops on an empty queue", () => {
    h.queue.next();
    h.queue.prev();
    expect(h.queue.currentIndex).toBe(-1);
    expect(h.opened).toEqual([]);
  });

  it("shifts the current index down when an earlier track is removed", async () => {
    h.queue.add([file("a"), file("b"), file("c")]);
    await h.settle();
    await h.queue.playAt(2);
    expect(h.queue.currentIndex).toBe(2);
    h.queue.remove(0);
    expect(h.queue.currentIndex).toBe(1);
    expect(h.queue.names).toEqual(["b", "c"]);
  });

  it("leaves the current index alone when a later track is removed", async () => {
    h.queue.add([file("a"), file("b"), file("c")]);
    await h.settle();
    h.queue.remove(2);
    expect(h.queue.currentIndex).toBe(0);
    expect(h.queue.names).toEqual(["a", "b"]);
  });

  it("plays the track that slid into the slot when the current is removed", async () => {
    h.queue.add([file("a"), file("b"), file("c")]);
    await h.settle();
    h.queue.remove(0); // removing the playing track
    await h.settle();
    expect(h.queue.names).toEqual(["b", "c"]);
    expect(h.queue.currentIndex).toBe(0);
    expect(h.opened).toEqual(["a", "b"]);
  });

  it("wraps to the first track when the removed current was last", async () => {
    h.queue.add([file("a"), file("b")]);
    await h.settle();
    await h.queue.playAt(1);
    h.queue.remove(1);
    await h.settle();
    expect(h.queue.names).toEqual(["a"]);
    expect(h.queue.currentIndex).toBe(0);
  });

  it("empties cleanly when the last track is removed", async () => {
    h.queue.add([file("a")]);
    await h.settle();
    h.queue.remove(0);
    await h.settle();
    expect(h.queue.length).toBe(0);
    expect(h.queue.currentIndex).toBe(-1);
    expect(h.events).toContain("empty");
    expect(h.elements[0]!.paused).toBe(true);
    // the play button must be told playback stopped, before the queue empties
    expect(h.events.lastIndexOf("playing:false")).toBeGreaterThan(
      h.events.lastIndexOf("playing:true"),
    );
    expect(h.events.indexOf("empty")).toBeGreaterThan(
      h.events.lastIndexOf("playing:false"),
    );
  });

  it("ignores out-of-range remove and playAt", async () => {
    h.queue.add([file("a")]);
    await h.settle();
    h.queue.remove(5);
    h.queue.remove(-1);
    await h.queue.playAt(9);
    expect(h.queue.length).toBe(1);
    expect(h.queue.currentIndex).toBe(0);
    expect(h.opened).toEqual(["a"]);
  });
});

describe("MusicQueue playback", () => {
  it("loops a single track on its own element instead of reopening it", async () => {
    const h = harness();
    h.queue.add([file("only.mp3")]);
    await h.settle();
    const el = h.elements[0]!;
    el.onended!();
    await h.settle();
    expect(h.opened).toEqual(["only.mp3"]); // not reopened
    expect(el.currentTime).toBe(0);
    expect(el.playCount).toBe(1);
  });

  it("advances to the next track when a multi-track queue ends one", async () => {
    const h = harness();
    h.queue.add([file("a"), file("b")]);
    await h.settle();
    h.elements[0]!.onended!();
    await h.settle();
    expect(h.queue.currentIndex).toBe(1);
    expect(h.opened).toEqual(["a", "b"]);
  });

  it("detaches the outgoing element's handlers on track change", async () => {
    const h = harness();
    h.queue.add([file("a"), file("b")]);
    await h.settle();
    const first = h.elements[0]!;
    await h.queue.playAt(1);
    expect(first.onended).toBeNull();
    expect(first.onplay).toBeNull();
    expect(first.onpause).toBeNull();
  });

  it("toggles play/pause on the live element", async () => {
    const h = harness();
    h.queue.add([file("a")]);
    await h.settle();
    const el = h.elements[0]!;
    h.queue.togglePlayPause();
    expect(el.paused).toBe(true);
    h.queue.togglePlayPause();
    expect(el.paused).toBe(false);
  });

  it("retries from the queue when toggled with no live element", async () => {
    // the first open fails, so the queue holds a track but no element. The
    // play/pause button should start it rather than doing nothing
    const h = harness({ failFirst: true });
    h.queue.add([file("a")]);
    await h.settle();
    expect(h.elements).toHaveLength(0);

    h.queue.togglePlayPause();
    await h.settle();
    expect(h.opened).toEqual(["a", "a"]);
    expect(h.elements).toHaveLength(1);
    expect(h.elements[0]!.paused).toBe(false);
  });

  it("seeks by fraction, clamped to 0..1", async () => {
    const h = harness();
    h.queue.add([file("a")]);
    await h.settle();
    const el = h.elements[0]!;
    h.queue.seek(0.25);
    expect(el.currentTime).toBe(25);
    h.queue.seek(2);
    expect(el.currentTime).toBe(100);
    h.queue.seek(-1);
    expect(el.currentTime).toBe(0);
  });

  it("does not seek when the duration is unknown", async () => {
    const h = harness();
    h.queue.add([file("a")]);
    await h.settle();
    const el = h.elements[0]!;
    el.duration = NaN;
    h.queue.seek(0.5);
    expect(el.currentTime).toBe(0);
  });

  it("reports an open failure instead of throwing", async () => {
    const h = harness({ failOn: "bad.mp3" });
    h.queue.add([file("bad.mp3")]);
    await h.settle();
    expect(h.events.some((e) => e.startsWith("error:"))).toBe(true);
  });

  it("exposes playback position and duration, zeroed when idle", async () => {
    const h = harness();
    expect(h.queue.currentTime).toBe(0);
    expect(h.queue.duration).toBe(0);
    h.queue.add([file("a")]);
    await h.settle();
    h.elements[0]!.currentTime = 12;
    expect(h.queue.currentTime).toBe(12);
    expect(h.queue.duration).toBe(100);
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function pendingHarness() {
  const h = harness();
  const requests: ReturnType<typeof deferred<HTMLAudioElement>>[] = [];
  h.host.open = () => {
    const request = deferred<HTMLAudioElement>();
    requests.push(request);
    return request.promise;
  };
  const resolve = (index: number) => {
    const el = new FakeAudio();
    el.src = `blob:${index}`;
    requests[index]!.resolve(el as unknown as HTMLAudioElement);
    return el;
  };
  return { ...h, requests, resolve };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("MusicQueue asynchronous playback", () => {
  it.each([true, false])(
    "releases superseded opens (newest first: %s)",
    async (newestFirst) => {
      const revoke = vi.spyOn(URL, "revokeObjectURL");
      const h = pendingHarness();
      h.queue.add([file("a"), file("b")]);
      const latest = h.queue.playAt(1);
      let stale: FakeAudio;
      let current: FakeAudio;
      if (newestFirst) {
        current = h.resolve(1);
        await latest;
        stale = h.resolve(0);
      } else {
        stale = h.resolve(0);
        await h.settle();
        current = h.resolve(1);
      }
      await h.settle();
      expect(stale.paused).toBe(true);
      expect(stale.onended).toBeNull();
      expect(revoke).toHaveBeenCalledWith(stale.src);
      expect(current.paused).toBe(false);
      expect(h.events.filter((e) => e.startsWith("track:"))).toEqual([
        "track:b",
      ]);
      h.queue.togglePlayPause();
      expect(current.paused).toBe(true);
      expect(h.queue.currentIndex).toBe(1);
    },
  );

  it("ignores a superseded rejection", async () => {
    const h = pendingHarness();
    h.queue.add([file("a"), file("b")]);
    const latest = h.queue.playAt(1);
    h.resolve(1);
    await latest;
    const events = [...h.events];
    h.requests[0]!.reject(new Error("stale failure"));
    await h.settle();
    expect(h.events).toEqual(events);
  });

  it("releases the outgoing track even when its replacement fails", async () => {
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    const h = harness({ failOn: "bad" });
    h.queue.add([file("a"), file("bad")]);
    await h.settle();
    const old = h.elements[0]!;
    await h.queue.playAt(1);
    expect(old.paused).toBe(true);
    expect(revoke).toHaveBeenCalledWith(old.src);
    expect(h.queue.duration).toBe(0);
    expect(h.events).toContain("error:boom");
    h.queue.togglePlayPause();
    await h.settle();
    expect(old.playCount).toBe(0);
    expect(h.opened).toEqual(["a", "bad", "bad"]);
  });

  it("clears the last loaded element so it cannot be resumed", async () => {
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    const h = harness();
    h.queue.add([file("a")]);
    await h.settle();
    h.elements[0]!.currentTime = 30;
    h.queue.remove(0);
    h.queue.togglePlayPause();
    expect(h.elements[0]!.playCount).toBe(0);
    expect(h.queue.currentTime).toBe(0);
    expect(h.queue.duration).toBe(0);
    expect(revoke).toHaveBeenCalledWith(h.elements[0]!.src);
  });

  it("releases an open that resolves after the queue was emptied", async () => {
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    const h = pendingHarness();
    h.queue.add([file("a")]);
    h.queue.remove(0);
    const events = [...h.events];
    const stale = h.resolve(0);
    await h.settle();
    h.queue.togglePlayPause();
    expect(stale.paused).toBe(true);
    expect(stale.playCount).toBe(0);
    expect(revoke).toHaveBeenCalledWith(stale.src);
    expect(h.queue.duration).toBe(0);
    expect(h.events).toEqual(events);
  });

  it("keeps the replacement when the removed loading track resolves later", async () => {
    const h = pendingHarness();
    h.queue.add([file("a"), file("b")]);
    h.queue.remove(0);
    const current = h.resolve(1);
    await h.settle();
    const stale = h.resolve(0);
    await h.settle();
    expect(stale.paused).toBe(true);
    expect(current.paused).toBe(false);
    expect(h.queue.names).toEqual(["b"]);
    expect(h.queue.currentIndex).toBe(0);
    expect(h.events).not.toContain("track:a");
  });
});

function engineHarness() {
  const elements: FakeAudio[] = [];
  const sources: {
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
  }[] = [];
  const resume = vi.fn<() => Promise<void>>().mockResolvedValue();
  vi.stubGlobal(
    "Audio",
    class extends FakeAudio {
      constructor() {
        super();
        this.paused = true;
        elements.push(this);
      }
    },
  );
  vi.stubGlobal(
    "AudioContext",
    class {
      state = "suspended";
      destination = {};
      resume = resume;
      createChannelSplitter() {
        return { connect: vi.fn() };
      }
      createAnalyser() {
        return {};
      }
      createGain() {
        return { connect: vi.fn(), gain: { value: 1 } };
      }
      createMediaElementSource() {
        const source = { connect: vi.fn(), disconnect: vi.fn() };
        sources.push(source);
        return source;
      }
    },
  );
  vi.spyOn(URL, "createObjectURL").mockImplementation(
    () => `blob:${elements.length}`,
  );
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  return { engine: new AudioEngine(), elements, sources, resume, revoke };
}

describe("AudioEngine asynchronous playback", () => {
  it("releases the URL and source when connecting the audio graph fails", async () => {
    const h = engineHarness();
    const source = {
      connect: vi.fn(() => {
        throw new Error("connection failed");
      }),
      disconnect: vi.fn(),
    };
    vi.spyOn(h.engine.ctx, "createMediaElementSource").mockReturnValueOnce(
      source as unknown as MediaElementAudioSourceNode,
    );
    await expect(h.engine.connectAudioFile(file("bad"))).rejects.toThrow(
      "connection failed",
    );
    expect(h.revoke).toHaveBeenCalledWith("blob:1");
    expect(h.elements[0]!.paused).toBe(true);
    expect(source.disconnect).toHaveBeenCalled();
  });

  it.each(["resume", "play"])(
    "releases the URL when %s fails",
    async (stage) => {
      const h = engineHarness();
      if (stage === "resume")
        h.resume.mockRejectedValueOnce(new Error("failed"));
      else
        vi.spyOn(FakeAudio.prototype, "play").mockRejectedValueOnce(
          new Error("failed"),
        );
      await expect(h.engine.connectAudioFile(file("bad"))).rejects.toThrow(
        "failed",
      );
      expect(h.elements[0]!.paused).toBe(true);
      expect(h.revoke).toHaveBeenCalledWith("blob:1");
      expect(h.sources[0]!.disconnect).toHaveBeenCalled();
    },
  );

  it("does not play a superseded file after resume completes", async () => {
    const h = engineHarness();
    const resume = deferred<void>();
    h.resume.mockReturnValueOnce(resume.promise);
    const stale = h.engine.connectAudioFile(file("a"));
    const rejected = expect(stale).rejects.toThrow("superseded");
    await h.engine.connectAudioFile(file("b"));
    expect(h.elements[0]!.paused).toBe(true);
    expect(h.revoke).toHaveBeenCalledWith("blob:1");
    resume.resolve();
    await rejected;
    expect(h.elements[0]!.playCount).toBe(0);
    expect(h.elements[1]!.paused).toBe(false);
    expect(h.sources[1]!.disconnect).not.toHaveBeenCalled();
  });

  it("pauses a superseded play that finishes after its replacement", async () => {
    const h = engineHarness();
    const play = deferred<void>();
    vi.spyOn(FakeAudio.prototype, "play").mockImplementationOnce(
      async function (this: FakeAudio) {
        await play.promise;
        this.paused = false;
      },
    );
    const stale = h.engine.connectAudioFile(file("a"));
    const rejected = expect(stale).rejects.toThrow("superseded");
    await Promise.resolve();
    await Promise.resolve();
    await h.engine.connectAudioFile(file("b"));
    play.resolve();
    await rejected;
    expect(h.elements[0]!.paused).toBe(true);
    expect(h.elements[1]!.paused).toBe(false);
    expect(h.revoke).toHaveBeenCalledWith("blob:1");
    expect(h.sources[1]!.disconnect).not.toHaveBeenCalled();
  });
});
