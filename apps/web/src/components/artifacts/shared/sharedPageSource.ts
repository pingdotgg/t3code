/**
 * The page sits in a frame with no address of its own. Without this, a link to a part of the page
 * would load the outer page in it, a link to a file beside it would open T4, and other sites would
 * be refused inside the frame.
 */
const FRAME_LINKS = `<script>addEventListener("click",(event)=>{
  if(event.defaultPrevented||!(event.target instanceof Element))return;
  const link=event.target.closest("a[href],area[href]");
  if(!link)return;
  const href=link.getAttribute("href").trim();
  if(href.startsWith("#")){
    event.preventDefault();
    let id=href.slice(1);
    try{id=decodeURIComponent(id)}catch{}
    const target=id===""||id==="top"?document.documentElement:document.getElementById(id)??document.getElementsByName(id)[0];
    target?.scrollIntoView({behavior:"smooth"});
  }else if(!/^(?:[a-z][a-z0-9+.-]*:|\\/\\/)/i.test(href)){
    event.preventDefault();
  }else if(/^(?:https?:|\\/\\/)/i.test(href)&&!link.hasAttribute("download")){
    link.target="_blank";
    link.rel="noopener noreferrer";
  }
});</script>`;

/** Added at the end, where it changes neither how the page is read nor what its scripts see. */
export const sharedPageSource = (html: string) => html + FRAME_LINKS;
