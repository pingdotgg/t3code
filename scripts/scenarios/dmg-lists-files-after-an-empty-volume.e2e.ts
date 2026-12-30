import * as NodeZlib from "node:zlib";
import { expect } from "e2e";

import { test, WEB } from "./dume.ts";

// A GPT disk with a fresh HFS+ volume and demo.dmg's HFS+ volume, both checked with fsck.hfsplus.
const disk =
  "m///XyCuB2xDxLD1pyJSEaPNhu2G7Ci+27zBjxv+COr3+96ec+8CP/5I7ABQIUgISgIho7a+DLNbFQKV5xdr+4fpdNJ1xJv6" +
  "15D2VBcNjZCpmRBp/N+c/koimefLJ8uK2BJd2aEFNg5ocM2LGsmxMIQqxmwrpcYS4MjageW8CHgJ4P+53/u1Wh/+Iqu0b1EL" +
  "Gkgm/TPAyCaJxAyrAAmxah/Qjk9o7y7KPg5H89lnnc0f8KJwKsuVzJ/ATMrO5DXtdZ5s701+uQoC9SF2x1vOldu/l3WxQNgJ" +
  "vhrxf4IAWvwnX0MBPyAAT/xlmK17zObpC6/DTgLcwA0ce7R/kK7k21ZugLeK1pchmHzI/iHJ2jmhHGo/Eev+WReagToAYAWH" +
  "j930wltfaTpPm7tR15OaMuXHLOgNPDcSAMByCocXuFjVPwBwRqvHQX5DmDK50QJ6jGOO41+4DgAoICG+J0oCAQoACAAAgOXv" +
  "qJX9OzoBUEABAsoJ+cYLRTMSmlsp17dLG11Pu1tRmPeiQTKwbtTQf1E3Z+ABQIC9IINZL9CKZjTBDSDRiWsAcAMdXf+JH4PP" +
  "AK7KWI6vAGDFYOGqdwAQgEaA7gEA75LPAAZ9BSDQPVPghEGGQCAVYtYLUo5mNMINPgQag7tcA4BulLoIAD5ZPQkFhAZ7+OrG" +
  "FAOQFg/Wqz7YykYkZHQWQg4AeGd8BvD0IgA5yA5PBKjuuwD+S78K4DDY3k4Kugjk5scgR2NAj0/xD6kfexV9kT97b15pv/Sl" +
  "YssFJxaTK+el0kr5/8EJhNrZbqJBMrhuNGHIovqvB8MDgOwnqMghAABxFZQfzILIOwCC7i0AK3IIAIOgFS13kfcKiwG6twIs" +
  "7RAAHFG1VygPACooIRZDWEMtovkMW/n5CqaYaLIADUg9s2jsHK9FAIi/QYUlP7OJJlw7EACn7I4vb38kbSbaj0gsmpDnxCWL" +
  "uYFA755ZdCHE47oKvSY2VsGJ4t8bkAFYDJIBJlpt5V/VYJuFDGeEKQTLGUIKCfOEbgTLEUZKQgFQ7KmAgAvUS8tOAT3XU5tN" +
  "TACe5AORtFvC57MZJIQZPK5IXAL06nTASCG+2PsXTrpWqJMPgyXQAQjiIwR4Cy8i6VDDPj5fSPAlfIgcknWYmoiTe7IKICoB" +
  "YhGQaKGgu8X22kYUkNFb3o2TilUr9N6to5bKnBzekwlfGm8Zj4spXCyCZyeUqflOaUQZGR0fv4KyVmu4VJ6GtzqqCIu7Baj1" +
  "mIiItjdfoab2gT2e6fL4EAcvoKzBBkTy7d8bybtCzba6ERVkdDZrGRW5GAVMkPumCqTC5fEBtqoRVeSMFO+KpFp5Bdm7Rmqv" +
  "cl947PQ0eiPjYtfb2+B7H/48BZE5FA0XXVFrn4vkqibSxuXy8YQi9SnvCEI7NJ9MfAbwoLXlZMvK5qnNvKafmi6aXmh8vvFK" +
  "Yyn/z9/zer42+z+7zIzpPpioecG1QwDiQfakgUMMG9IUK26zUc5rqQHwVmgtAKYHAAybr7ICwE8hB4C3LgOAJRuP8tazdSPi" +
  "kVWuSDyyWvg2srtmJ1e2lS9ylAGy8G1kVYQAkHHkwI43QMXR1mZTuNBmO4DrAODehBqT1H4E3LEeAMAUO/n/H7gOAB6uBwcC" +
  "AILuAMAugFLY7ZNg8m0rN8Bbxfi0FCYfsn9IsnZOKIfaT8S6f9aFZqAOAFjB4WO3oLReWClN52lzN+p6UlOm/JgFvYHnRgIA" +
  "HAeHAPs2AEHMipVbXaIK/9ILCDvB9dvqd6gPBGAo4AcE4Im/DLN1j9k8feF12PkRAbiBGzj2aP8A";

function diskImage() {
  const raw = NodeZlib.brotliDecompressSync(Buffer.from(disk, "base64"));
  const sectorBytes = 512;
  const sectors = raw.length / sectorBytes;
  const partitions = [
    { name: "Primary GPT (GPT : 0)", start: 0, end: 2048 },
    { name: "Empty (Apple_HFS : 1)", start: 2048, end: 6144 },
    { name: "Demo (Apple_HFS : 2)", start: 6144, end: 9880 },
    { name: "Backup GPT (GPT : 3)", start: 9880, end: sectors },
  ];
  let storedBytes = 0;
  const chunks: Buffer[] = [];
  const checksums = Buffer.alloc(partitions.length * 4);
  const blockTables = partitions.map(({ name, start, end }, id) => {
    const bytes = raw.subarray(start * sectorBytes, end * sectorBytes);
    const compressed = NodeZlib.deflateSync(bytes);
    const checksum = NodeZlib.crc32(bytes);
    checksums.writeUInt32BE(checksum, id * 4);
    const count = BigInt(end - start);
    const table = Buffer.alloc(204 + 2 * 40);
    table.write("mish");
    table.writeUInt32BE(1, 4);
    table.writeBigUInt64BE(BigInt(start), 8);
    table.writeBigUInt64BE(count, 16);
    table.writeUInt32BE(end - start, 32);
    table.writeUInt32BE(id, 36);
    table.writeUInt32BE(2, 64);
    table.writeUInt32BE(32, 68);
    table.writeUInt32BE(checksum, 72);
    table.writeUInt32BE(2, 200);
    table.writeUInt32BE(0x80000005, 204);
    table.writeBigUInt64BE(count, 220);
    table.writeBigUInt64BE(BigInt(storedBytes), 228);
    table.writeBigUInt64BE(BigInt(compressed.length), 236);
    table.writeUInt32BE(0xffffffff, 244);
    table.writeBigUInt64BE(count, 252);
    chunks.push(compressed);
    storedBytes += compressed.length;
    return `<dict>
<key>Attributes</key><string>0x0050</string>
<key>CFName</key><string>${name}</string>
<key>Data</key><data>
${table.toString("base64")}
</data>
<key>ID</key><string>${id}</string>
<key>Name</key><string>${name}</string>
</dict>`;
  });
  const plist = Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>resource-fork</key><dict><key>blkx</key><array>${blockTables.join("\n")}</array></dict></dict></plist>`,
  );
  const trailer = Buffer.alloc(sectorBytes);
  trailer.write("koly");
  trailer.writeUInt32BE(4, 4);
  trailer.writeUInt32BE(sectorBytes, 8);
  trailer.writeUInt32BE(1, 12);
  trailer.writeBigUInt64BE(BigInt(storedBytes), 32);
  trailer.writeUInt32BE(1, 56);
  trailer.writeUInt32BE(1, 60);
  trailer.writeBigUInt64BE(BigInt(storedBytes), 216);
  trailer.writeBigUInt64BE(BigInt(plist.length), 224);
  trailer.writeUInt32BE(2, 352);
  trailer.writeUInt32BE(32, 356);
  trailer.writeUInt32BE(NodeZlib.crc32(checksums), 360);
  trailer.writeUInt32BE(1, 488);
  trailer.writeBigUInt64BE(BigInt(sectors), 492);
  return Buffer.concat([...chunks, plist, trailer]);
}

test(
  "A disk image preview finds files after an empty HFS+ volume",
  WEB,
  async ({ dume, app, browser, screen }) => {
    await dume.project("demo", { "installer.dmg": diskImage() });
    await dume.open();
    await screen.getByRole("button", "New thread in demo", { exact: true }).tap();
    await browser.keyboard.press("Control+p");
    await screen.getByPlaceholder("Search files…").fill("installer.dmg");
    await screen.getByRole("option", "installer.dmg", { exact: false }).tap();

    try {
      await expect(screen.getByRole("button", "Demo.app", { exact: true })).toBeVisible();
    } finally {
      await app.screenshot("multi-volume-image-contents");
    }
  },
);
