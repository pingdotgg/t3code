import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";

type RecordData = Record<string, unknown>;
type Columns = [keys: string[], values: unknown[][]];
type PackedRecords = [order: number[], groups: Columns[]];

const isRecord = (value: unknown): value is RecordData =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function pack(records: ReadonlyArray<RecordData>): PackedRecords {
  const groups = new Map<string, { index: number; keys: string[]; records: RecordData[] }>();
  const order = records.map((record) => {
    const keys = Object.keys(record);
    const shape = JSON.stringify(keys);
    let group = groups.get(shape);
    if (group === undefined) {
      group = { index: groups.size, keys, records: [] };
      groups.set(shape, group);
    }
    group.records.push(record);
    return group.index;
  });
  return [
    order,
    Array.from(groups.values(), ({ keys, records }): Columns => [
      keys,
      keys.map((key) => {
        const values = records.map((record) => record[key]);
        return values.every((value) => Object.is(value, values[0])) ? values.slice(0, 1) : values;
      }),
    ]),
  ];
}

const ParsedJson = Schema.declare((_: unknown): _ is unknown => true, {
  toCodecJson: () => undefined,
});

const PackedRecords = Schema.Tuple([
  Schema.Array(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  Schema.Array(Schema.Tuple([Schema.Array(Schema.String), Schema.Array(Schema.Array(ParsedJson))])),
]);
const readPacked = Schema.decodeUnknownOption(PackedRecords);

function unpack(encoded: unknown): RecordData[] | undefined {
  const packed = readPacked(encoded);
  if (packed._tag === "None") return undefined;
  const [order, groups] = packed.value;
  const counts = groups.map(() => 0);
  for (const index of order) {
    const count = counts[index];
    if (count === undefined) return undefined;
    counts[index] = count + 1;
  }
  for (const [index, [keys, columns]] of groups.entries()) {
    if (
      keys.length > 64 ||
      columns.length !== keys.length ||
      columns.some((column) => column.length !== 1 && column.length !== counts[index])
    )
      return undefined;
  }
  counts.fill(0);
  return order.map((index) => {
    const [keys, columns] = groups[index]!;
    const offset = counts[index]!;
    counts[index] = offset + 1;
    return Object.fromEntries(
      keys.map((key, column) => [
        key,
        columns[column]![columns[column]!.length === 1 ? 0 : offset],
      ]),
    );
  });
}

// Group equal shapes and transpose the values so IDs, timestamps and status values
// compress together. This runs outside the ID-table codec so it can pack the numeric IDs.
export const withCompactHistoryRows = <S extends Schema.Top>(schema: S) => {
  const codec = Schema.toCodecJson(schema);
  type Encoded = typeof codec.Encoded;
  return ParsedJson.pipe(
    Schema.decodeTo(codec, {
      decode: SchemaGetter.transform((raw: unknown): Encoded => {
        if (!isRecord(raw) || raw.compactRows !== 1) return raw as Encoded;
        const { compactRows: _, rowItems, items, messages, ...rest } = raw;
        const rows = unpack(items);
        const details = unpack(rowItems);
        const decodedMessages = messages === undefined ? undefined : unpack(messages);
        if (
          rows === undefined ||
          details === undefined ||
          rows.length !== details.length ||
          (messages !== undefined && decodedMessages === undefined)
        )
          return null as Encoded;
        return {
          ...rest,
          items: rows.map((row, index) => ({ ...row, item: details[index]! })),
          ...(decodedMessages === undefined ? {} : { messages: decodedMessages }),
        } as Encoded;
      }),
      encode: SchemaGetter.transform((encoded: Encoded): unknown => {
        if (!isRecord(encoded) || encoded.compactRows !== true) return encoded;
        const { compactRows: _, items, messages, ...rest } = encoded;
        if (
          !Array.isArray(items) ||
          items.length < 24 ||
          !items.every(
            (row): row is RecordData & { item: RecordData } =>
              isRecord(row) && isRecord(row.item) && Object.keys(row.item).length <= 64,
          )
        ) {
          return { ...rest, items, ...(messages === undefined ? {} : { messages }) };
        }
        return {
          ...rest,
          compactRows: 1,
          items: pack(items.map(({ item: _, ...row }) => row)),
          rowItems: pack(items.map(({ item }) => item)),
          ...(Array.isArray(messages) ? { messages: pack(messages) } : {}),
        };
      }),
    }),
  );
};
