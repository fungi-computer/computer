// The distribution package must work offline as the real Computer user.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import test from "node:test";
import { promisify } from "node:util";
import { ownProofContainers } from "../../../tooling/proof-containers/proof-janitor.mjs";
import { proofImage } from "./proof-image.mjs";

const run = promisify(execFile);
const owner = ownProofContainers("computer-ffmpeg");
const compose = `
set -euo pipefail
test "$(id -u)" -ne 0
work=$(mktemp -d)
cd "$work"
trap 'rm -rf "$work"' EXIT
for spec in 'a red 96x64 24' 'b blue 96x64 24' 'c green 64x96 30'; do
  read -r name color size rate <<< "$spec"
  ffmpeg -hide_banner -loglevel error -f lavfi -i "color=c=$color:s=$size:r=$rate:d=0.5" \
    -c:v libx264 -pix_fmt yuv420p -an "$name.mp4"
done
# A non-musical test tone, not a downloaded soundtrack.
ffmpeg -hide_banner -loglevel error -f lavfi -i 'sine=frequency=440:sample_rate=48000:duration=2' sound.wav
for second in b c; do
  ffmpeg -hide_banner -loglevel error -i a.mp4 -i "$second.mp4" -i sound.wav \
    -filter_complex '[0:v]scale=96:96:force_original_aspect_ratio=decrease,pad=96:96:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=24,setpts=PTS-STARTPTS[v0];[1:v]scale=96:96:force_original_aspect_ratio=decrease,pad=96:96:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=24,setpts=PTS-STARTPTS[v1];[v0][v1]concat=n=2:v=1:a=0[v]' \
    -map '[v]' -map 2:a:0 -c:v libx264 -preset ultrafast -pix_fmt yuv420p \
    -c:a aac -shortest -movflags +faststart "$second-out.mp4"
  ffmpeg -hide_banner -loglevel error -i "$second-out.mp4" -f null -
  ffprobe -v error -show_entries stream=codec_name,codec_type,width,height,pix_fmt,r_frame_rate:format=format_name,duration \
    -of json "$second-out.mp4" > "$second.json"
done
node -e 'const fs=require("node:fs");console.log(JSON.stringify(["b","c"].map(n=>JSON.parse(fs.readFileSync(n+".json","utf8")))))'
`;

test("the Computer image joins matching and different clips with sound offline", async () => {
  const image = await proofImage();
  const started = await run("docker", [
    "run",
    "--detach",
    "--network",
    "none",
    ...owner.runLabels,
    image,
  ]);
  const container = started.stdout.trim();
  assert.match(container, /^[a-f0-9]{64}$/u);
  try {
    // Let the image's ordinary startup create its distinct unprivileged user.
    await run(
      "docker",
      [
        "exec",
        container,
        "bash",
        "-c",
        "until id fungi >/dev/null 2>&1; do sleep 0.05; done",
      ],
      { timeout: 60_000 },
    );
    const result = await run(
      "docker",
      [
        "exec",
        "--user",
        "fungi",
        "--env",
        "HOME=/workspace",
        container,
        "bash",
        "-lc",
        compose,
      ],
      { timeout: 60_000, maxBuffer: 1024 * 1024 },
    );
    const outputs = JSON.parse(result.stdout);
    assert.equal(outputs.length, 2);
    for (const output of outputs) {
      assert.deepEqual(
        output.streams.map(({ codec_name }) => codec_name),
        ["h264", "aac"],
      );
      assert.equal(output.streams[0].pix_fmt, "yuv420p");
      assert.equal(output.streams[0].width, 96);
      assert.equal(output.streams[0].height, 96);
      assert.equal(output.streams[0].r_frame_rate, "24/1");
      assert.ok(output.format.format_name.split(",").includes("mp4"));
      // Allow one output frame plus ffprobe's microsecond rounding.
      assert.ok(
        Math.abs(Number(output.format.duration) - 1) <= 1 / 24 + 0.000001,
        JSON.stringify(output),
      );
    }
  } finally {
    await run("docker", ["rm", "--force", container]);
  }
});
