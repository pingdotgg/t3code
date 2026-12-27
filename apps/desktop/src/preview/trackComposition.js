(() => {
  const finish = () => {
    globalThis.__t3PreviewComposition?.resolve();
    delete globalThis.__t3PreviewComposition;
  };
  document.addEventListener(
    "compositionstart",
    () => {
      finish();
      globalThis.__t3PreviewComposition = Promise.withResolvers();
    },
    true,
  );
  document.addEventListener("compositionend", finish, true);
  document.addEventListener("blur", finish, true);
})();
