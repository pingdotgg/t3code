import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import sharp from "sharp";

import { desktopDmgLayout, resolveDesktopProductName } from "../build-desktop-artifact.ts";
import { ReleaseError, run } from "./run.ts";

const encodeLayout = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

// Finder needs a volume-specific alias. The background is the first and only file
// when we read the HFS+ creation date and nextCatalogID from the volume header.
const finderLayout = String.raw`
import datetime, json, os, sys
from ds_store import DSStore
from mac_alias import Alias, VolumeInfo, TargetInfo

layout, app = json.loads(sys.argv[1]), sys.argv[2]
name, image = layout["title"], ".background.tiff"
with open("volume.hfs", "rb") as f:
    f.seek(1024)
    header = f.read(68)
assert header[:2] == b"H+"
def utc(t):
    return datetime.datetime.fromtimestamp(int(t), datetime.timezone.utc)
created = utc(int.from_bytes(header[16:20], "big") - 2082844800)
cnid = int.from_bytes(header[64:68], "big") - 1
volume = VolumeInfo(name, created, b"H+", 0, 0, bytes(2), posix_path="/Volumes/" + name)
target = TargetInfo(0, image, 2, cnid, utc(os.stat("volume.hfs").st_mtime), bytes(4), bytes(4),
                    folder_name=name, carbon_path=(name + ":" + image).encode(), posix_path="/" + image)
background = Alias(volume=volume, target=target).to_bytes()
bounds = "{{400, 240}, {%d, %d}}" % (layout["window"]["width"], layout["window"]["height"])
with DSStore.open("contents/.DS_Store", "w+") as store:
    store["."]["vSrn"] = ("long", 1)
    store["."]["icvl"] = ("type", b"icnv")
    store["."]["bwsp"] = dict(WindowBounds=bounds, ShowToolbar=False, ShowStatusBar=False,
                               ShowPathbar=False, ShowSidebar=False, ShowTabView=False)
    store["."]["icvp"] = dict(viewOptionsVersion=1, backgroundType=2, backgroundImageAlias=background,
                               iconSize=float(layout["iconSize"]), textSize=float(layout["iconTextSize"]),
                               arrangeBy="none", labelOnBottom=True, showIconPreview=False,
                               scrollPositionX=0.0, scrollPositionY=0.0)
    for item in layout["contents"]:
        itemName = app if item["type"] == "file" else os.path.basename(item["path"])
        store[itemName]["Iloc"] = (item["x"], item["y"])
`;

export const packageMac = Effect.fn("release.packageMac")(function* (input: {
  readonly root: string;
  readonly version: string;
  readonly output: string;
  readonly scratch: string;
  readonly cache: string;
  readonly log: string;
  readonly arch: "x64" | "arm64";
  readonly app: string;
  readonly resources: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { root, version, output, scratch, log, arch, app, resources } = input;
  const layout = desktopDmgLayout(version);
  const product = resolveDesktopProductName(version);
  const name = path.basename(app);
  const base = path.join(output, `AK-Code-${version}-${arch}`);
  const dmg = `${base}.dmg`;
  const standalone = `${base}.app`;
  const cwd = yield* fs.makeTempDirectoryScoped({ directory: scratch, prefix: "dmg-" });
  const contents = path.join(cwd, "contents");
  const python = path.join(input.cache, "tools/dmg-venv/bin/python3");
  const options = { cwd, log, env: { TZ: "UTC" } };
  const hfs = "volume.hfs";
  const background = ".background.tiff";
  const svg = path.join(
    root,
    "apps/desktop/resources",
    layout.background.replace(/\.png$/, ".svg"),
  );
  yield* fs.makeDirectory(contents);
  yield* fs.copyFile(path.join(resources, "icon.icns"), path.join(contents, ".VolumeIcon.icns"));
  yield* fs.symlink(layout.contents[1].path, path.join(contents, "Applications"));
  yield* Effect.tryPromise({
    try: () =>
      sharp(svg)
        .resize(layout.window.width * 2, layout.window.height * 2)
        .withMetadata({ density: 144 })
        .tiff({ compression: "lzw", xres: 144 / 25.4, yres: 144 / 25.4 })
        .toFile(path.join(cwd, background)),
    catch: () => new ReleaseError({ message: `Could not render the installer artwork at ${svg}.` }),
  });
  const size = Number.parseInt(
    yield* spawner.string(ChildProcess.make("du", ["-sm", "--apparent-size", "--", app])),
    10,
  );
  yield* run("truncate", ["-s", `${size + 128}M`, hfs], options);
  yield* run("mkfs.hfsplus", ["-v", layout.title, hfs], options);
  yield* run("hfsplus", [hfs, "add", background, `/${background}`], options);
  yield* run(
    (yield* fs.exists(python)) ? python : "python3",
    ["-I", "-c", finderLayout, yield* encodeLayout(layout), name],
    options,
  );
  yield* fs.rename(app, path.join(contents, name));
  yield* run("hfsplus", ["-s", "clone_link", "-m", "no", hfs, "addall", "contents"], options);
  yield* run("hfsplus", [hfs, "attr", "/", "C"], options);
  yield* run("fsck.hfsplus", ["-fn", hfs], options);
  yield* run("dmg", ["-c", "zlib", "-l", "6", "build", hfs, dmg], options);
  yield* run("dmg", ["extract", dmg, "check.hfs"], options);
  yield* run("cmp", [hfs, "check.hfs"], options);
  yield* fs.makeDirectory(path.join(cwd, "check"));
  yield* run("hfsplus", ["check.hfs", "extractall", "/", "check"], options);
  yield* run("cmp", [background, `check/${background}`], options);
  yield* fs.remove(path.join(cwd, "check", background));
  yield* run("diff", ["-qr", "--no-dereference", "contents", "check"], options);
  yield* run("test", ["-x", path.join("check", name, "Contents/MacOS", product)], options);
  yield* run("cp", ["-a", "--reflink=auto", "--", path.join(contents, name), standalone], options);
  return [dmg, standalone] as const;
}, Effect.scoped);
