(() => {
  const finish = () => {
    globalThis.__dumePreviewComposition?.resolve();
    delete globalThis.__dumePreviewComposition;
  };
  document.addEventListener(
    "compositionstart",
    () => {
      finish();
      globalThis.__dumePreviewComposition = Promise.withResolvers();
    },
    true,
  );
  document.addEventListener("compositionend", finish, true);
  document.addEventListener("blur", finish, true);
})();
