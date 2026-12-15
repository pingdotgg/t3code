/**
 * A website's pages, run in an origin of their own: scripts work, but nothing in the frame reaches
 * the app's sign-in, storage or page. The server sends the same sandbox with every page.
 */
export function SiteFrame({ src, title }: { readonly src: string; readonly title: string }) {
  return (
    <iframe
      src={src}
      title={title}
      sandbox="allow-scripts allow-forms allow-popups allow-downloads"
      className="size-full border-0"
      style={{ backgroundColor: "Canvas" }}
    />
  );
}
