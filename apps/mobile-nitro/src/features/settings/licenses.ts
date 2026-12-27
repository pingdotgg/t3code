import { foldSearchText } from "@t3tools/shared/path";
import { msg, type Msg } from "gt-i18n";

import type { MessageResolver } from "../../i18n/messages.ts";

/**
 * The Nitro app's direct JS dependencies, bundled native libraries, and bundled fonts.
 * Update this list when a direct dependency or bundled native package changes.
 */
export interface LicenseEntry {
  readonly key: string;
  readonly name: string;
  readonly version: string | Msg;
  readonly license: string;
  readonly source: string;
  readonly noticeText: string;
}

function mitNotice(copyright: string): string {
  return [
    "MIT License",
    "",
    copyright,
    "",
    'Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:',
    "",
    "The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.",
    "",
    'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.',
  ].join("\n");
}

function apacheNotice(copyright: string): string {
  return [
    "Apache License, Version 2.0",
    "",
    copyright,
    "",
    'Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except in compliance with the License. You may obtain a copy of the License at:',
    "",
    "http://www.apache.org/licenses/LICENSE-2.0",
    "",
    'Unless required by applicable law or agreed to in writing, software distributed under the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the License for the specific language governing permissions and limitations under the License.',
  ].join("\n");
}

function oflNotice(copyright: string): string {
  return [
    "SIL Open Font License, Version 1.1",
    "",
    copyright,
    "",
    "Permission is hereby granted, free of charge, to any person obtaining a copy of the Font Software, to use, study, copy, merge, embed, modify, redistribute, and sell modified and unmodified copies of the Font Software, subject to the SIL Open Font License 1.1 conditions.",
    "",
    "Full text: https://openfontlicense.org/open-font-license-official-text/",
  ].join("\n");
}

export const NITRO_LICENSES: ReadonlyArray<LicenseEntry> = [
  {
    key: "XcodesCleanupKit",
    name: "XcodesCleanupKit",
    version: msg("Host cache cleaner"),
    license: "MIT",
    source: "https://github.com/XcodesOrg/XcodesCleanupKit",
    noticeText: mitNotice("Copyright (c) 2026 XcodesCleanupKit contributors"),
  },
  {
    key: "dev-cleaner",
    name: "dev-cleaner",
    version: msg("Host cache cleaner"),
    license: "MIT",
    source: "https://github.com/jemishavasoya/dev-cleaner",
    noticeText: mitNotice("Copyright (c) 2025 Jemish Vasoya"),
  },
  {
    key: "npkill",
    name: "npkill",
    version: msg("Build cache scanner"),
    license: "MIT",
    source: "https://github.com/voidcosmos/npkill",
    noticeText: mitNotice("Copyright (c) 2025 Estefanía García Gallardo and Juan Torres Gómez"),
  },
  {
    key: "flutterkill",
    name: "flutterkill",
    version: msg("Build cache scanner"),
    license: "MIT",
    source: "https://github.com/akshaynexus/flutterkill",
    noticeText: mitNotice("Copyright (c) 2025 Estefanía García Gallardo and Juan Torres Gómez"),
  },
  {
    key: "nitro-ui@0.6.1",
    name: "NitroUI (renderer, runtime, navigation, networking, glass, CLI)",
    version: "0.6.1",
    license: "MIT",
    source: "https://github.com/margelo/nitro-ui",
    noticeText: mitNotice("Copyright (c) Margelo GmbH"),
  },
  {
    key: "react@19.3.0",
    name: "React",
    version: "19.3.0",
    license: "MIT",
    source: "https://github.com/facebook/react",
    noticeText: mitNotice("Copyright (c) Meta Platforms, Inc. and affiliates."),
  },
  {
    key: "effect@4.1.5",
    name: "Effect",
    version: "4.1.5",
    license: "MIT",
    source: "https://github.com/Effect-TS/effect",
    noticeText: mitNotice("Copyright (c) Effectful Technologies, Inc."),
  },
  {
    key: "@effect/atom-react@4.1.5",
    name: "@effect/atom-react",
    version: "4.1.5",
    license: "MIT",
    source: "https://github.com/Effect-TS/effect",
    noticeText: mitNotice("Copyright (c) Effectful Technologies, Inc."),
  },
  {
    key: "clerk-ios@1.8.1",
    name: "clerk-ios",
    version: "1.8.1",
    license: "MIT",
    source: "https://github.com/clerk/clerk-ios",
    noticeText: mitNotice("Copyright (c) Clerk, Inc."),
  },
  {
    key: "react-native-enriched-markdown@1.2.0-t3.20",
    name: "react-native-enriched-markdown (T3 fork, native renderer only)",
    version: "1.2.0-t3.20",
    license: "MIT",
    source: "https://github.com/juliusmarminge/enriched-markdown",
    noticeText: mitNotice("Copyright (c) Software Mansion and T3 Code contributors"),
  },
  {
    key: "synara",
    name: "Synara",
    version: msg("adapted features"),
    license: "MIT",
    source: "https://github.com/Emanuele-web04/synara",
    noticeText: mitNotice(
      "Copyright (c) 2026 T3 Tools Inc.\nCopyright (c) 2026 Emanuele Di Pietro",
    ),
  },
  {
    key: "better-t3",
    name: "Better T3",
    version: msg("adapted features"),
    license: "MIT",
    source: "https://github.com/paolo-auletta/better-t3",
    noticeText: mitNotice("Copyright (c) 2026 T3 Tools Inc.\nCopyright (c) 2026 Paolo Auletta"),
  },
  {
    key: "pele@1.8.0",
    name: "Pele (Mermaid SVG renderer)",
    version: "1.8.0",
    license: "MIT",
    source: "https://github.com/obsidianmd/pele",
    noticeText: [
      mitNotice("Copyright (c) 2026 kepano"),
      "",
      'The reset icon of the zoom controls is "rotate-ccw" from Lucide v1.14.0 (https://lucide.dev), under the ISC License:',
      "",
      "Copyright (c) 2026 Lucide Icons and Contributors",
      "",
      "Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted, provided that the above copyright notice and this permission notice appear in all copies.",
      "",
      'THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.',
    ].join("\n"),
  },
  {
    key: "ratex@0.1.15",
    name: "RaTeX",
    version: "0.1.15",
    license: "MIT",
    source: "https://github.com/erweixin/RaTeX",
    noticeText: mitNotice("Copyright (c) erweixin"),
  },
  {
    key: "katex-fonts",
    name: "KaTeX mathematical fonts",
    version: "RaTeX 0.1.15",
    license: "OFL-1.1",
    source: "https://github.com/KaTeX/KaTeX",
    noticeText: oflNotice("Copyright (c) 2014-2018 Khan Academy (<www.khanacademy.org>)"),
  },
  {
    key: "tree-sitter",
    name: "tree-sitter runtime and grammars",
    version: msg("pinned by the markdown fork"),
    license: "MIT",
    source: "https://github.com/tree-sitter/tree-sitter",
    noticeText: mitNotice("Copyright (c) Max Brunsfeld and tree-sitter contributors"),
  },
  {
    key: "apple-speech-t3voice",
    name: "Apple Speech engine (adapted from @react-native-ai/apple)",
    version: msg`vendored in ${{ module: "T3Voice" }}`,
    license: "MIT",
    source: "https://github.com/callstackincubator/ai",
    noticeText: mitNotice("Copyright (c) Callstack"),
  },
  {
    key: "ghostty",
    name: "Ghostty (libghostty-vt terminal emulator)",
    version: msg("bundled native library"),
    license: "MIT",
    source: "https://github.com/ghostty-org/ghostty",
    noticeText: mitNotice("Copyright (c) Mitchell Hashimoto"),
  },
  {
    key: "gt-i18n",
    name: "gt-i18n",
    version: "12.x",
    license: "MIT",
    source: "https://github.com/generaltranslation/gt",
    noticeText: mitNotice("Copyright (c) General Translation, Inc."),
  },
  {
    key: "diff",
    name: "diff (jsdiff)",
    version: "8.x",
    license: "BSD-3-Clause",
    source: "https://github.com/kpdecker/jsdiff",
    noticeText: [
      "BSD 3-Clause License",
      "",
      "Copyright (c) 2009-2015, Kevin Decker <kpdecker@gmail.com>",
      "",
      "Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met:",
      "1. Redistributions of source code must retain the above copyright notice, this list of conditions and the following disclaimer.",
      "2. Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following disclaimer in the documentation and/or other materials provided with the distribution.",
      "3. Neither the name of the copyright holder nor the names of its contributors may be used to endorse or promote products derived from this software without specific prior written permission.",
    ].join("\n"),
  },
  {
    key: "dm-sans",
    name: "DM Sans",
    version: "Google Fonts",
    license: "OFL-1.1",
    source: "https://github.com/googlefonts/dm-fonts",
    noticeText: oflNotice("Copyright 2014-2023 The DM Sans Project Authors (Colophon Foundry)."),
  },
  {
    key: "meslolgs-nf",
    name: "MesloLGS NF",
    version: "Nerd Fonts",
    license: "Apache-2.0",
    source: "https://github.com/romkatv/powerlevel10k",
    noticeText: apacheNotice(
      "Copyright 2009 André Berg, Roman Perepelitsa, and Nerd Fonts contributors.",
    ),
  },
  {
    key: "androidx-material",
    name: "AndroidX & Material Components for Android",
    version: msg("bundled on Android"),
    license: "Apache-2.0",
    source: "https://github.com/material-components/material-components-android",
    noticeText: apacheNotice("Copyright (c) The Android Open Source Project"),
  },
  {
    key: "okhttp",
    name: "OkHttp",
    version: msg("bundled on Android"),
    license: "Apache-2.0",
    source: "https://github.com/square/okhttp",
    noticeText: apacheNotice("Copyright (c) Block, Inc."),
  },
];

export function filterNitroLicenses(
  entries: ReadonlyArray<LicenseEntry>,
  query: string,
  resolve: MessageResolver,
): ReadonlyArray<LicenseEntry> {
  const terms = foldSearchText(query.trim()).split(/\s+/).filter(Boolean);
  if (terms.length === 0) return entries;
  return entries.filter((entry) => {
    const haystack = foldSearchText(
      [entry.name, resolve(entry.version), entry.license, entry.source].join(" "),
    );
    return terms.every((term) => haystack.includes(term));
  });
}

export function findNitroLicense(
  entries: ReadonlyArray<LicenseEntry>,
  key: string,
): LicenseEntry | undefined {
  return entries.find((entry) => entry.key === key);
}
