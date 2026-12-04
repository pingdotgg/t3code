// Turkish. Same shape as `en` (see `Messages`). `{name}` placeholders survive translation.
import type { Messages } from "./en";

export const tr: Messages = {
  layout: {
    defaultTitle: "T3 Code",
    defaultDescription: "T3 Code. Kodlama ajanları için açık kaynaklı kontrol merkezi.",
    socialImageAlt:
      "T3 Code, Claude Code, Codex, OpenCode, Grok Build ve Antigravity gibi kodlama ajanları için açık kaynaklı bir kontrol merkezi.",
    homeLabel: "T3 Code ana sayfası",
    docs: "Belgeler",
    download: "İndir",
    starsLabel: "GitHub'da T3 Code'a yıldız verin. Şu anda {stars} yıldızı var.",
    githubStars: "GitHub'da {stars} yıldız",
    language: "Dil",
    mitLicensed: "MIT lisanslı",
    iosApp: "iOS uygulaması",
    androidApp: "Android uygulaması",
    terms: "Koşullar",
    privacy: "Gizlilik",
    security: "Güvenlik",
  },
  home: {
    title: "T3 Code | Kodlama ajanları için açık kaynaklı kontrol merkezi",
    description: "T3 Code. Kodlama ajanları için açık kaynaklı kontrol merkezi.",
    heroTitle: ["Kodlama ajanları için", "açık kaynaklı", "kontrol merkezi."],
    heroSub:
      "Claude Code, Codex, Antigravity, OpenCode ve Grok Build araçlarını tek bir yerden yönetin. Mevcut aboneliğinizi kullanın. İsterseniz projenin tamamını fork'layın.",
    downloadForMac: "macOS için indir",
    downloadForWindows: "Windows için indir",
    downloadForLinux: "Linux için indir",
    downloadForIos: "iOS için indir",
    downloadForAndroid: "Android için indir",
    sourceLink: "Kodumuzu çalın (yasal olarak)",
    alsoOnPhone: "Telefonunuzda da:",
    screenshotAlt:
      "Tek bir oturumda Claude, Codex, Muse ve Gemini alt ajanlarını çalıştıran T3 Code",
    endorsementsTitle: "{users} geliştiriciden fazlası bize katlanıyor",
    endorsementsSub: "Hatta bazıları hakkımızda tweet bile attı.",
    endorsementsLabel: "Geliştirici yorumları",
    readPost: "{handle} kullanıcısının X'teki gönderisini okuyun",
    harnessTitle: "Mevcut aboneliğinizi kullanın",
    harnessBody:
      "T3 Code token satmaz. Claude Code, Codex, Antigravity, OpenCode veya Grok Build hesabınızı bağlayın. T3 Code ajanları yönetirken siz kendi aboneliğinizi kullanmaya devam edersiniz.",
    googleSignIn: "Google ile oturum açma",
    harnessPoints: [
      "API anahtarı satmıyoruz, ek kota koymuyoruz.",
      "Oturumun ortasında model değiştirin.",
      "Her hafta yeni ajan desteği geliyor.",
    ],
    gitVisualLabel:
      "T3 Code Git iş akışının çizimi: bir diff'i inceleyin, değişiklikleri commit edip push yapın ve bir pull request açın.",
    prReady: "Hazır",
    prCommits: "3 commit",
    viewDiff: "Diff'i görüntüle",
    openPullRequest: "Pull request aç",
    commitPush: "Commit et ve push yap",
    gitTitle: "Commit, push ve PR için tek düğme.",
    gitBody:
      "Her ajan oturumu kendi dalında çalışır. Sonuçtan memnun kaldığınızda tek tıkla GitHub'da PR açın. Başlık, açıklama ve değişiklik günlüğü otomatik hazırlanır. Terminalle uğraşmanız gerekmez.",
    gitPoints: [
      "Otomatik oluşturulan PR başlıkları ve açıklamaları",
      "Push yapmadan önce değişiklikleri satır satır inceleyin",
      "Taslak PR açın, PR'ları birbirine bağlayın veya mevcut PR'ları güncelleyin",
      "Mevcut GitHub kimlik doğrulamanızla çalışır",
    ],
    openTitle: "Beğenmediğiniz bir şey mi var? Projeyi fork'layın.",
    openPoints: [
      { lead: "Arayüzü değiştirin.", rest: "Her ekranı kendi zevkinize göre yeniden tasarlayın." },
      {
        lead: "Bir ajan ekleyin.",
        rest: "Kendi araçlarınızı, modellerinizi ve akışlarınızı bağlayın.",
      },
      {
        lead: "Kendi sürümünüzü yayımlayın.",
        rest: "Kendi sunucunuzda barındırın veya kendi ürününüz olarak dağıtın.",
      },
    ],
    stars: "{stars} yıldız",
    forkOnGithub: "GitHub'da fork'layın",
    browseSource: "Kaynak koda göz atın",
    ctaTitle: "Ajanlarınız bir terminalden daha iyisini hak ediyor.",
    ctaSub:
      "T3 Code ücretsiz, açık kaynaklı ve hızlı. Uygulamayı kurun, abonesi olduğunuz kodlama aracını bağlayın ve bırakın ajanlarınız işe koyulsun.",
    otherPlatforms: "Diğer platformlar",
  },
  download: {
    title: "T3 Code'u macOS, Windows ve Linux için indirin | T3 Code",
    description:
      "Resmî T3 Code masaüstü uygulamasını macOS, Windows veya Linux için indirin ya da iOS ve Android uygulamalarını edinin. Tek resmî indirme sitesi t3.codes'tur.",
    breadcrumb: "İndir",
    heading: "T3 Code'u indirin",
    channelLabel: "Sürüm kanalı",
    stable: "Kararlı",
    nightly: "Nightly",
    intelNote: "Intel Mac mi kullanıyorsunuz? {link}.",
    intelLink: "x64 derlemesini indirin",
    armNote: "ARM mı kullanıyorsunuz? arm64 {deb} veya {appimage} dosyasını indirin.",
    mobile: "Mobil",
    iphoneIpad: "iPhone ve iPad",
    terminal: "Terminal",
    tryOnce: "Ya da yüklemeden bir kez deneyin:",
    allBuilds: "Tüm derlemeler için {link} bağlantısını izleyin.",
    releasesPage: "GitHub'daki sürümler sayfası",
    builtAgo: "{age} derlendi",
    releasesFallback: "Sürümler",
  },
};
