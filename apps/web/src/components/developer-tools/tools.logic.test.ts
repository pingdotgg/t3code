import { editField, nextCronDates } from "./cron.logic";
import { convertDataStorage } from "./datastore.logic";
import {
  calculateSubnet,
  convertIpv4Bases,
  getSubnetSplitPage,
  maskToPrefix,
  parseIpv4,
  parseIpv4Cidr,
  planSubnetSplit,
  prefixForRequiredHosts,
  wildcardToPrefix,
} from "./subnet.logic";
import { describe, expect, it } from "vite-plus/test";
import { base64Text, formatJson, localTimestamp, password, timestampDate } from "./tools.logic";

it("round trips UTF-8 including a leading BOM and rejects binary input", () => {
  const text = "\uFEFF工具 🧰";
  expect(base64Text(base64Text(text, false), true)).toBe(text);
  expect(() => base64Text("/w==", true)).toThrow();
  expect(() => base64Text("?!", true)).toThrow();
});

it("formats JSON without changing large integers or duplicate keys", () => {
  expect(formatJson('{"id":9007199254740993,"id":1}')).toBe(
    '{\n  "id": 9007199254740993,\n  "id": 1\n}',
  );
  expect(() => formatJson("[".repeat(65) + "]".repeat(65))).toThrow();
  expect(() => formatJson('{\n "x": }')).toThrow();
});

it("handles negative and zero timestamps with an explicit unit", () => {
  expect(timestampDate("-1", "seconds").getTime()).toBe(-1000);
  expect(timestampDate("0", "milliseconds").getTime()).toBe(0);
  for (const input of ["", "1e2", "8640000000000001"]) {
    expect(() => timestampDate(input, "milliseconds")).toThrow();
  }
});

it("converts a local calendar time in either unit and rejects normalized or incomplete dates", () => {
  const leapDay = new Date(2024, 1, 29, 1, 2, 3).getTime();
  expect(localTimestamp("2024/2/29 1:02:03", "seconds")).toBe(leapDay / 1000);
  expect(localTimestamp("2024/02/29 01:02:03", "milliseconds")).toBe(leapDay);
  for (const input of ["2023/2/29 0:0:0", "2024/2/29 24:0:0", "2024/0/1 0:0:0", "2024/2/29", ""]) {
    expect(() => localTimestamp(input, "seconds")).toThrow();
  }
});

it("previews five future local schedule times using crontab day matching", () => {
  const now = new Date("2026-01-01T00:00:00Z");
  const runs = nextCronDates("0 9 13 * FRI", "Asia/Shanghai", now);
  expect(runs.map((date) => date.toISOString().slice(0, 13))).toEqual([
    "2026-01-02T01",
    "2026-01-09T01",
    "2026-01-13T01",
    "2026-01-16T01",
    "2026-01-23T01",
  ]);
  expect(() => nextCronDates("* * * * * *", "UTC", now)).toThrow();
  expect(() => nextCronDates("0 0 31 2 *", "UTC", now)).toThrow();
});

it("previews Quartz seconds, weekday numbering and finite years in the selected zone", () => {
  const now = new Date("2026-01-01T00:00:00Z");
  expect(nextCronDates("2/5 * * * * ?", "UTC", now)[1]?.toISOString()).toBe(
    "2026-01-01T00:00:07.000Z",
  );
  expect(nextCronDates("0 0 9 ? * 1-7/2", "UTC", now)[0]?.toISOString()).toBe(
    "2026-01-01T09:00:00.000Z",
  );
  expect(
    nextCronDates("0 0 0 1 JAN ? 2098-2099", "Asia/Shanghai", now).map((d) => d.toISOString()),
  ).toEqual(["2097-12-31T16:00:00.000Z", "2098-12-31T16:00:00.000Z"]);
  expect(nextCronDates("* * * * * ? 2020", "UTC", now)).toEqual([]);
  for (const expr of ["0 0 0 ? * 0", "0 0 0 ? * ?", "0 0 0 1 * ? 2026/0"]) {
    expect(() => nextCronDates(expr, "UTC", now)).toThrow();
  }
});

it("pairs Quartz day fields and keeps the crontab day fields independent", () => {
  const quartz = ["0", "0", "9", "1", "*", "?"];
  expect(editField(quartz, "weekday", "MON")).toBe("0 0 9 ? * MON");
  expect(editField(quartz, "day", "?")).toBe("0 0 9 ? * *");
  expect(editField(quartz, "year", "2099")).toBe("0 0 9 1 * ? 2099");
  expect(editField(["0", "9", "13", "*", "FRI"], "weekday", "MON")).toBe("0 9 13 * MON");
});

it("generates the requested length and includes every selected character class", () => {
  const value = password(24, ["upper", "lower", "digit", "symbol"]);
  expect(value).toHaveLength(24);
  for (const characterClass of [/[A-Z]/, /[a-z]/, /[0-9]/, /[^A-Za-z0-9]/]) {
    expect(value).toMatch(characterClass);
  }
  expect(password(8, ["digit"])).toMatch(/^\d{8}$/);
  for (const length of [0, NaN, 12.5, 129]) expect(() => password(length, ["digit"])).toThrow();
  expect(() => password(24, [])).toThrow();
});

describe("data storage conversion", () => {
  it("converts binary (1024) and decimal (1000) bases exactly, including large EB values", () => {
    const oneEiB = convertDataStorage("1", "EB", "binary");
    expect(oneEiB).toEqual({
      status: "ok",
      values: {
        bit: "9223372036854775808",
        B: "1152921504606846976",
        KB: "1125899906842624",
        MB: "1099511627776",
        GB: "1073741824",
        TB: "1048576",
        PB: "1024",
        EB: "1",
      },
    });

    const oneEB = convertDataStorage("1", "EB", "decimal");
    expect(oneEB).toEqual({
      status: "ok",
      values: {
        bit: "8000000000000000000",
        B: "1000000000000000000",
        KB: "1000000000000000",
        MB: "1000000000000",
        GB: "1000000000",
        TB: "1000000",
        PB: "1000",
        EB: "1",
      },
    });
  });

  it("handles decimals, zero, and tiny bit-to-EB fractions without floating-point drift", () => {
    const dec = convertDataStorage("0.1", "GB", "decimal");
    expect(dec.status === "ok" && dec.values.B).toBe("100000000");
    expect(dec.status === "ok" && dec.values.MB).toBe("100");

    const bin = convertDataStorage("1.5", "GB", "binary");
    expect(bin.status === "ok" && bin.values.MB).toBe("1536");
    expect(bin.status === "ok" && bin.values.B).toBe("1610612736");

    const oneBitDec = convertDataStorage("1", "bit", "decimal");
    expect(oneBitDec.status === "ok" && oneBitDec.values.B).toBe("0.125");
    expect(oneBitDec.status === "ok" && oneBitDec.values.EB).toBe("1.25e-19");

    const oneBitBin = convertDataStorage("1", "bit", "binary");
    expect(oneBitBin.status === "ok" && oneBitBin.values.KB).toBe("0.0001220703125");
    expect(oneBitBin.status === "ok" && oneBitBin.values.EB).toBe("1.08420217249e-19");

    const zero = convertDataStorage("0.00", "MB", "binary");
    expect(zero.status === "ok" && zero.values.bit).toBe("0");
    expect(convertDataStorage("   ", "MB", "binary")).toEqual({ status: "empty" });
  });

  it("rejects negative, malformed, and overly huge inputs", () => {
    expect(convertDataStorage("-1", "GB", "binary")).toEqual({
      status: "error",
      reason: "negative",
    });
    for (const bad of ["abc", "1.2.3", "NaN", "Infinity", "1e", "."]) {
      expect(convertDataStorage(bad, "GB", "binary")).toEqual({
        status: "error",
        reason: "invalid",
      });
    }
    expect(convertDataStorage("1e100", "EB", "binary")).toEqual({
      status: "error",
      reason: "overflow",
    });
    expect(convertDataStorage("9".repeat(65), "EB", "binary")).toEqual({
      status: "error",
      reason: "overflow",
    });
    expect(convertDataStorage("1e-31", "EB", "binary").status).toBe("ok");
    expect(convertDataStorage("1e-41", "EB", "binary")).toEqual({
      status: "error",
      reason: "underflow",
    });
  });
});

describe("IPv4 subnet calculator", () => {
  it("calculates /24, /0, RFC 3021 /31, and /32 edge cases accurately", () => {
    const c24 = calculateSubnet(parseIpv4("192.168.1.10")!, 24);
    expect(c24).toMatchObject({
      cidr: "192.168.1.0/24",
      maskDotted: "255.255.255.0",
      maskHex: "0xFFFFFF00",
      maskBinary: "11111111.11111111.11111111.00000000",
      wildcardDotted: "0.0.0.255",
      networkDotted: "192.168.1.0",
      broadcastDotted: "192.168.1.255",
      firstUsableDotted: "192.168.1.1",
      lastUsableDotted: "192.168.1.254",
      totalAddresses: 256,
      usableHosts: 254,
      ipClass: "C",
      scope: "private",
    });

    const c0 = calculateSubnet(parseIpv4("10.20.30.40")!, 0);
    expect(c0).toMatchObject({
      cidr: "0.0.0.0/0",
      maskDotted: "0.0.0.0",
      wildcardDotted: "255.255.255.255",
      networkDotted: "0.0.0.0",
      broadcastDotted: "255.255.255.255",
      firstUsableDotted: "0.0.0.1",
      lastUsableDotted: "255.255.255.254",
      totalAddresses: 4294967296,
      usableHosts: 4294967294,
      ipClass: "A",
      scope: "private",
    });

    const c31 = calculateSubnet(parseIpv4("10.0.0.1")!, 31);
    expect(c31).toMatchObject({
      cidr: "10.0.0.0/31",
      maskDotted: "255.255.255.254",
      wildcardDotted: "0.0.0.1",
      networkDotted: "10.0.0.0",
      broadcastDotted: "10.0.0.1",
      firstUsableDotted: "10.0.0.0",
      lastUsableDotted: "10.0.0.1",
      totalAddresses: 2,
      usableHosts: 2,
    });

    const c32 = calculateSubnet(parseIpv4("8.8.8.8")!, 32);
    expect(c32).toMatchObject({
      cidr: "8.8.8.8/32",
      maskDotted: "255.255.255.255",
      wildcardDotted: "0.0.0.0",
      networkDotted: "8.8.8.8",
      broadcastDotted: "8.8.8.8",
      firstUsableDotted: "8.8.8.8",
      lastUsableDotted: "8.8.8.8",
      totalAddresses: 1,
      usableHosts: 1,
      ipClass: "A",
      scope: "public",
    });
  });

  it("classifies special IPv4 ranges and rejects invalid or non-contiguous masks", () => {
    expect(calculateSubnet(parseIpv4("127.0.0.1")!, 8).scope).toBe("loopback");
    expect(calculateSubnet(parseIpv4("169.254.1.1")!, 16).scope).toBe("link-local");
    expect(calculateSubnet(parseIpv4("224.0.0.1")!, 4)).toMatchObject({
      ipClass: "D",
      scope: "multicast",
    });
    expect(calculateSubnet(parseIpv4("240.0.0.1")!, 4)).toMatchObject({
      ipClass: "E",
      scope: "reserved",
    });
    expect(calculateSubnet(parseIpv4("172.16.0.1")!, 12)).toMatchObject({
      ipClass: "B",
      scope: "private",
    });
    expect(calculateSubnet(parseIpv4("100.64.0.1")!, 10).scope).toBe("cgnat");

    expect(maskToPrefix(parseIpv4("0.0.0.0")!)).toBe(0);
    expect(maskToPrefix(parseIpv4("255.255.255.255")!)).toBe(32);
    expect(maskToPrefix(parseIpv4("255.255.240.0")!)).toBe(20);
    expect(maskToPrefix(parseIpv4("255.0.255.0")!)).toBeNull();
    expect(maskToPrefix(parseIpv4("0.255.255.255")!)).toBeNull();
    expect(wildcardToPrefix(parseIpv4("0.0.0.255")!)).toBe(24);
    expect(wildcardToPrefix(parseIpv4("0.255.0.255")!)).toBeNull();

    expect(parseIpv4Cidr("192.168.1.10/24")).toEqual({
      ip: parseIpv4("192.168.1.10"),
      prefix: 24,
    });
    for (const bad of ["256.0.0.1", "01.2.3.4", "1.2.3", "192.168.1.1/33", "192.168.1.1/-1"]) {
      expect(bad.includes("/") ? parseIpv4Cidr(bad) : parseIpv4(bad)).toBeNull();
    }
  });

  it("sizes required hosts and paginates large subnet splits in O(1)", () => {
    expect(prefixForRequiredHosts(1)).toBe(32);
    expect(prefixForRequiredHosts(2)).toBe(31);
    expect(prefixForRequiredHosts(3)).toBe(29);
    expect(prefixForRequiredHosts(254)).toBe(24);
    expect(prefixForRequiredHosts(255)).toBe(23);
    expect(prefixForRequiredHosts(4294967294)).toBe(0);
    expect(prefixForRequiredHosts(4294967295)).toBeNull();
    expect(prefixForRequiredHosts(0)).toBeNull();

    const bySubnets = planSubnetSplit(parseIpv4("192.168.1.10")!, 24, "subnets", 4);
    expect("error" in bySubnets).toBe(false);
    if (!("error" in bySubnets)) {
      expect(bySubnets).toMatchObject({ newPrefix: 26, subnetCount: 4, usablePerSubnet: 62 });
      expect(getSubnetSplitPage(bySubnets, 0, 2)).toEqual([
        {
          index: 1,
          network: "192.168.1.0/26",
          usableRange: "192.168.1.1 – 192.168.1.62",
          broadcast: "192.168.1.63",
        },
        {
          index: 2,
          network: "192.168.1.64/26",
          usableRange: "192.168.1.65 – 192.168.1.126",
          broadcast: "192.168.1.127",
        },
      ]);
    }

    const byHosts = planSubnetSplit(parseIpv4("10.0.0.0")!, 24, "hosts", 50);
    expect("error" in byHosts ? byHosts : { p: byHosts.newPrefix, n: byHosts.subnetCount }).toEqual(
      { p: 26, n: 4 },
    );

    const hugeSplit = planSubnetSplit(parseIpv4("0.0.0.0")!, 0, "subnets", 4294967296);
    expect("error" in hugeSplit).toBe(false);
    if (!("error" in hugeSplit)) {
      expect(hugeSplit.newPrefix).toBe(32);
      const tail = getSubnetSplitPage(hugeSplit, 429496729, 10);
      expect(tail).toHaveLength(6);
      expect(tail.at(-1)).toEqual({
        index: 4294967296,
        network: "255.255.255.255/32",
        usableRange: "255.255.255.255",
        broadcast: "255.255.255.255",
      });
    }

    expect(planSubnetSplit(parseIpv4("10.0.0.0")!, 30, "subnets", 5)).toEqual({
      error: "too-many-subnets",
    });
    expect(planSubnetSplit(parseIpv4("10.0.0.0")!, 24, "hosts", 300)).toEqual({
      error: "too-many-hosts",
    });
  });

  it("round-trips IPv4 across dotted, unsigned integer, hex, and binary formats", () => {
    const expected = {
      ip: 3232235786,
      dotted: "192.168.1.10",
      integer: "3232235786",
      hex: "0xC0A8010A",
      binary: "11000000.10101000.00000001.00001010",
    };
    expect(convertIpv4Bases("192.168.1.10", "dotted")).toEqual(expected);
    expect(convertIpv4Bases("3232235786", "integer")).toEqual(expected);
    expect(convertIpv4Bases("0xc0a8010a", "hex")).toEqual(expected);
    expect(convertIpv4Bases("C0.A8.01.0A", "hex")).toEqual(expected);
    expect(convertIpv4Bases("11000000.10101000.00000001.00001010", "binary")).toEqual(expected);
    expect(convertIpv4Bases("11000000101010000000000100001010", "binary")).toEqual(expected);
    expect(convertIpv4Bases("4294967296", "integer")).toBeNull();
    expect(convertIpv4Bases("0x100000000", "hex")).toBeNull();
    expect(convertIpv4Bases("1010", "binary")).toBeNull();
  });
});
