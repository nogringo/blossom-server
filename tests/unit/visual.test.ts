import { assertEquals } from "@std/assert";
import sharp from "sharp";
import { runMediaProcess } from "../../src/optimize/process.ts";
import { isVisualFile, isVisualMime } from "../../src/optimize/visual.ts";

const TONE = ["-f", "lavfi", "-i", "sine=duration=1"];
const PICTURE = ["-f", "lavfi", "-i", "color=size=32x32:rate=1:duration=1"];
const H264 = ["-c:v", "libx264", "-threads", "1"];

Deno.test("isVisualMime: images and videos, in any case and with parameters", () => {
  for (const type of ["image/png", "IMAGE/PNG", "video/mp4; codecs=avc1", " image/svg+xml"]) assertEquals(isVisualMime(type), true, type);
  for (const type of ["audio/webm", "application/octet-stream", "text/image/png", "", null]) assertEquals(isVisualMime(type), false, `${type}`);
});

Deno.test("isVisualFile: judges the content, whatever the name", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const cases: [name: string, visual: boolean, write: (path: string) => Promise<unknown>][] = [];
    const encoded = (name: string, visual: boolean, args: string[]) =>
      cases.push([name, visual, (path) => runMediaProcess("ffmpeg", ["-nostdin", "-v", "error", ...args, path], 10_000)]);
    const raw = (name: string, content: string | Uint8Array) =>
      cases.push([name, false, (path) => typeof content === "string" ? Deno.writeTextFile(path, content) : Deno.writeFile(path, content)]);

    for (const format of ["png", "jpeg", "webp", "gif", "avif"] as const) {
      const image = sharp({ create: { width: 8, height: 8, channels: 3, background: "red" } }).toFormat(format);
      cases.push([`${format}.bin`, true, (path) => image.toFile(path)]);
    }
    encoded("video", true, [...PICTURE, ...H264, "-f", "mp4"]);
    encoded("video-as-m4a", true, [...PICTURE, ...H264, "-f", "mp4", "-brand", "M4A "]);
    encoded("voice-mp4", false, [...TONE, "-c:a", "aac", "-f", "mp4"]);
    encoded("voice-webm", false, [...TONE, "-c:a", "libopus", "-f", "webm"]);
    encoded("voice-ogg", false, [...TONE, "-c:a", "libopus", "-f", "ogg"]);
    raw("encrypted", new Uint8Array(4096).map((_, i) => (i * 167 + 13) % 251));
    raw("text", "hello");
    raw("empty", "");

    await Promise.all(cases.map(async ([name, visual, write]) => {
      await write(`${dir}/${name}`);
      // More than two probes at once answer null.
      let result = await isVisualFile(`${dir}/${name}`);
      while (result === null) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        result = await isVisualFile(`${dir}/${name}`);
      }
      assertEquals(result, visual, name);
    }));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("isVisualFile: a video container that cannot be probed counts as visual", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const path = `${dir}/broken.mp4`;
    await Deno.writeFile(path, new Uint8Array([0, 0, 0, 24, ...new TextEncoder().encode("ftypisom0000isommp42"), 1, 2, 3]));
    assertEquals(await isVisualFile(path), true);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
