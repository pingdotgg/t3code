// Polish. Same shape as `en` (see `Messages`). `{name}` placeholders survive translation.
import type { Messages } from "./en";

export const pl: Messages = {
  layout: {
    defaultTitle: "T3 Code",
    defaultDescription: "T3 Code. Open source'owa płaszczyzna sterowania dla agentów kodujących.",
    socialImageAlt:
      "T3 Code: open source'owa płaszczyzna sterowania dla agentów kodujących, z Claude Code, Codex, OpenCode, Grok Build, Muse Code i Antigravity.",
    homeLabel: "Strona główna T3 Code",
    docs: "Dokumentacja",
    webApp: "Wersja webowa",
    download: "Pobierz",
    starsLabel: "Oznacz T3 Code gwiazdką na GitHubie, {stars} gwiazdek",
    githubStars: "{stars} gwiazdek na GitHubie",
    language: "Język",
    mitLicensed: "Licencja MIT",
    iosApp: "Aplikacja na iOS",
    androidApp: "Aplikacja na Androida",
    terms: "Warunki",
    privacy: "Prywatność",
    security: "Bezpieczeństwo",
  },
  home: {
    title: "T3 Code | Open source'owa płaszczyzna sterowania dla agentów kodujących",
    description: "T3 Code. Open source'owa płaszczyzna sterowania dla agentów kodujących.",
    heroTitle: ["Najlepszy sposób", "na zarządzanie", "agentami."],
    heroLead: "Przynieś własną subskrypcję.",
    heroSub:
      "Używaj Claude Code, Codex i innych w planach, za które już płacisz. Przy biurku albo na telefonie.",
    downloadForMac: "Pobierz na macOS",
    downloadForWindows: "Pobierz na Windows",
    downloadForLinux: "Pobierz na Linuksa",
    downloadForIos: "Pobierz na iOS",
    downloadForAndroid: "Pobierz na Androida",
    desktop: "Komputer",
    openSource: "Open source na GitHubie",
    appOfTheYear: "Aplikacja roku",
    sourceLink: "Ukradnij nasz kod (legalnie)",
    screenshotAlt: "T3 Code uruchamiający subagenty Claude, Codex, Muse i Gemini w jednym wątku",
    endorsementsTitle: "Tolerowany przez ponad {users} programistów",
    harnessTitle: ["Przynieś własną", "subskrypcję."],
    harnessBody:
      "Aplikacja jest darmowa. Korzystaj z subskrypcji, za które już płacisz. Zacznij zadanie w Claude Code i dokończ je w Codex, w tym samym wątku.",
    googleSignIn: "Logowanie Google",
    phoneAlt: "T3 Code na telefonie z wątkami agentów z trzech maszyn",
    phonesTitle: ["Odejdź od biurka.", "Twoi agenci pracują dalej."],
    phonesBody:
      "Te same wątki, te same maszyny, mniejszy ekran. Zatwierdź polecenie na siłowni. Otwórz PR z kanapy.",
    phoneCaptions: {
      threads: "Wszyscy agenci i maszyny w jednej skrzynce.",
      thread: "Rozmawiaj z agentem, nie z laptopem.",
      review: "Przeczytaj każdą linię, zanim ją wydasz.",
      terminal: "Prawdziwy terminal w kieszeni.",
    },
    liveActivityAlt: "Aktywność na żywo na ekranie blokady: 3 aktywnych agentów, 2 wymaga uwagi",
    gitVisualLabel:
      "Ilustracja przepływu Git w T3 Code: przegląd diffa, commit i push zmian oraz otwarcie pull requesta.",
    prReady: "Gotowy",
    viewDiff: "Zobacz diff",
    commitPush: "Commit, push i PR",
    gitTitle: "Jeden przycisk: commit, push i PR.",
    gitBody:
      "Każdy wątek agenta pisze na własnej gałęzi. Gdy wszystko wygląda dobrze, jeden przycisk otwiera PR na GitHubie z wygenerowanym tytułem, opisem i listą zmian. Bez tańczenia w terminalu.",
    openTitle: "Nie podoba Ci się coś? Sforkuj to.",
    openLead: "Każda linijka jest open source.",
    openPoints: [
      { lead: "Zmień interfejs.", rest: "Przystosuj każdy ekran do własnego gustu." },
      { lead: "Dodaj agenta.", rest: "Podłącz własne narzędzia, modele i przepływy." },
      {
        lead: "Wydaj własną wersję.",
        rest: "Hostuj samodzielnie albo dystrybuuj jako swój produkt.",
      },
    ],
    ctaTitle: ["Twoi agenci zasługują na coś", "lepszego niż terminal."],
  },
  download: {
    title: "Pobierz T3 Code na macOS, Windows i Linux | T3 Code",
    description:
      "Pobierz oficjalną aplikację desktopową T3 Code na macOS, Windows lub Linux albo pobierz aplikacje na iOS i Androida. t3.codes to jedyna oficjalna strona pobierania.",
    breadcrumb: "Pobierz",
    heading: "Pobierz T3 Code",
    channelLabel: "Kanał wydań",
    stable: "Stabilna",
    nightly: "Nightly",
    intelNote: "Masz Maca z Intelem? {link}.",
    intelLink: "Pobierz wersję x64",
    linuxNote:
      "Aby korzystać z aktualizacji w aplikacji, zainstaluj pakiet .deb lub uruchom plik AppImage bezpośrednio. Rozpakowane kopie nie mogą się same aktualizować.",
    mobile: "Mobile",
    iphoneIpad: "iPhone i iPad",
    terminal: "Terminal",
    tryOnce: "Albo wypróbuj bez instalacji:",
    allBuilds: "Wszystkie wersje znajdziesz na: {link}",
    releasesPage: "stronie wydań na GitHubie",
    builtAgo: "Zbudowano {age}",
    releasesFallback: "Wydania",
  },
};
