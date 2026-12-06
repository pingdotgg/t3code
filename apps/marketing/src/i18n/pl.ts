// Polish. Same shape as `en` (see `Messages`). `{name}` placeholders survive translation.
import type { Messages } from "./en";

export const pl: Messages = {
  layout: {
    defaultTitle: "L3 Code",
    defaultDescription: "L3 Code. Open source'owa płaszczyzna sterowania dla agentów kodujących.",
    homeLabel: "Strona główna L3 Code",
    docs: "Dokumentacja",
    download: "Pobierz",
    language: "Język",
    mitLicensed: "Licencja MIT",
    terms: "Licencja",
    privacy: "Prywatność",
    security: "Bezpieczeństwo",
  },
  home: {
    forkNotice: "Nieoficjalny fork",
    title: "L3 Code | Open source'owa płaszczyzna sterowania dla agentów kodujących",
    description: "L3 Code. Open source'owa płaszczyzna sterowania dla agentów kodujących.",
    heroTitle: ["Open source'owa", "płaszczyzna sterowania", "dla agentów kodujących."],
    heroSub:
      "Orkiestruj Claude Code, Codex, Antigravity, OpenCode, Grok Build z jednego miejsca. Używaj własnej subskrypcji. Sforkuj całość.",
    sourceLink: "Ukradnij nasz kod (legalnie)",
    harnessTitle: "Przynieś własną subskrypcję",
    harnessBody:
      "L3 Code nie odsprzedaje tokenów. Podłącz Claude Code, Codex, Antigravity, OpenCode lub Grok Build z danymi uwierzytelniającymi, które już masz. My nimi orkiestrujemy, a Ty zachowujesz swój plan.",
    googleSignIn: "Logowanie Google",
    harnessPoints: [
      "Bez odsprzedaży kluczy. Bez limitów.",
      "Zmieniaj modele w trakcie wątku.",
      "Kolejne harnessy wypuszczamy co tydzień.",
    ],
    gitVisualLabel:
      "Ilustracja przepływu Git w L3 Code: przegląd diffa, commit i push zmian oraz otwarcie pull requesta.",
    prReady: "Gotowy",
    prCommits: "3 commity",
    viewDiff: "Zobacz diff",
    openPullRequest: "Otwórz pull request",
    commitPush: "Commit i push",
    gitTitle: "Jeden przycisk: commit, push i PR.",
    gitBody:
      "Każdy wątek agenta pisze na własnej gałęzi. Gdy wszystko wygląda dobrze, jeden przycisk otwiera PR na GitHubie z wygenerowanym tytułem, opisem i listą zmian. Bez tańczenia w terminalu.",
    gitPoints: [
      "Automatycznie generowane tytuły i opisy PR",
      "Przegląd diffa przed pushem",
      "Draft PR, stack PR, amend PR",
      "Działa z Twoim istniejącym logowaniem do GitHuba",
    ],
    openTitle: "Nie podoba Ci się coś? Sforkuj to.",
    openPoints: [
      { lead: "Zmień interfejs.", rest: "Przystosuj każdy ekran do własnego gustu." },
      { lead: "Dodaj agenta.", rest: "Podłącz własne narzędzia, modele i przepływy." },
      {
        lead: "Wydaj własną wersję.",
        rest: "Hostuj samodzielnie albo dystrybuuj jako swój produkt.",
      },
    ],
    forkOnGithub: "Forkuj na GitHubie",
    browseSource: "Przeglądaj kod źródłowy",
    ctaTitle: "Twoi agenci zasługują na coś lepszego niż terminal.",
    ctaSub:
      "L3 Code jest darmowy, open source i szybki. Zainstaluj go, podłącz harness, za który już płacisz, i pozwól agentom zabrać się do pracy.",
  },
  download: {
    title: "Pobierz L3 Code",
    description:
      "Pliki AppImage dla Linuksa aktualizują się z GitHub Releases. Pobierz i zainstaluj ręcznie niepodpisany obraz DMG dla macOS.",
    heading: "Pobierz L3 Code",
    releasesPage: "stronie wydań na GitHubie",
  },
};
