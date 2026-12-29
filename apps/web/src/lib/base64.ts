// The web app uses ES2023 types and supports browsers without Uint8Array.fromBase64.
const Bytes: typeof Uint8Array & {
  fromBase64?(input: string): Uint8Array<ArrayBuffer>;
} = Uint8Array;

export function base64Bytes(base64: string) {
  if (Bytes.fromBase64) return Bytes.fromBase64(base64);

  // Uint8Array.from on a string builds a temporary array of every character.
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}
