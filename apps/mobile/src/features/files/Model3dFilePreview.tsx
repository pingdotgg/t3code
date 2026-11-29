import { useGT } from "gt-react-native";
import { WebView } from "react-native-webview";

function scriptValue(value: string) {
  return JSON.stringify(value).replaceAll("<", "\\u003c");
}

const htmlForModel = (
  uri: string,
  name: string,
  messages: {
    readonly loading: string;
    readonly download: string;
    readonly parserLoad: string;
    readonly parserParse: string;
    readonly fallback: string;
  },
) => `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body,canvas{margin:0;width:100%;height:100%;overflow:hidden;background:#111318}#loading,#error{font:14px system-ui;padding:16px;position:absolute}#loading{color:#d1d5db}#error{color:#fca5a5}</style><div id="loading"></div><div id="error"></div><canvas id="c"></canvas><script type="importmap">{"imports":{"three":"https://unpkg.com/three@0.180.0/build/three.module.js","three/addons/":"https://unpkg.com/three@0.180.0/examples/jsm/"}}</script><script type="module">
import * as THREE from 'three';import{TrackballControls}from'three/addons/controls/TrackballControls.js';import{STLLoader}from'three/addons/loaders/STLLoader.js';
const canvas=document.querySelector('#c'),renderer=new THREE.WebGLRenderer({canvas,antialias:true}),scene=new THREE.Scene(),camera=new THREE.PerspectiveCamera(45,1,.01,1e4),controls=new TrackballControls(camera,canvas),root=new THREE.Group(),loading=document.querySelector('#loading'),error=document.querySelector('#error');loading.textContent=${scriptValue(messages.loading)};controls.staticMoving=false;controls.dynamicDampingFactor=.15;controls.rotateSpeed=2;controls.zoomSpeed=1.2;controls.panSpeed=.6;controls.minDistance=0;controls.maxDistance=Infinity;scene.background=new THREE.Color(0x111318);scene.add(root,new THREE.HemisphereLight(0xffffff,0x303040,2));const light=new THREE.DirectionalLight(0xffffff,2);light.position.set(3,5,4);scene.add(light);let frame=0;const render=()=>{frame=0;controls.update();renderer.render(scene,camera)},invalidate=()=>{if(frame===0)frame=requestAnimationFrame(render)};function resize(){renderer.setSize(innerWidth,innerHeight,false);camera.aspect=innerWidth/innerHeight;camera.updateProjectionMatrix();controls.handleResize();invalidate()}addEventListener('resize',resize);controls.addEventListener('change',invalidate);canvas.addEventListener('pointermove',invalidate);canvas.addEventListener('wheel',invalidate);render();
try{const response=await fetch(${scriptValue(uri)});if(!response.ok)throw new Error(${scriptValue(messages.download)});const bytes=await response.arrayBuffer();if(${scriptValue(name)}.toLowerCase().endsWith('.stl')){const g=new STLLoader().parse(bytes);g.computeVertexNormals();root.add(new THREE.Mesh(g,new THREE.MeshStandardMaterial({color:0x75a9d8,roughness:.7})))}else{const s=document.createElement('script');s.src='https://unpkg.com/occt-import-js@0.0.12/dist/occt-import-js.js';await new Promise((resolve,reject)=>{s.onload=resolve;s.onerror=()=>reject(new Error(${scriptValue(messages.parserLoad)}));document.head.append(s)});const occt=await window.occtimportjs({locateFile:()=> 'https://unpkg.com/occt-import-js@0.0.12/dist/occt-import-js.wasm'}),r=occt.ReadStepFile(new Uint8Array(bytes));if(!r.success)throw new Error(${scriptValue(messages.parserParse)});for(const m of r.meshes){const g=new THREE.BufferGeometry();g.setAttribute('position',new THREE.Float32BufferAttribute(m.attributes.position.array,3));if(m.attributes.normal)g.setAttribute('normal',new THREE.Float32BufferAttribute(m.attributes.normal.array,3));g.setIndex(m.index.array);root.add(new THREE.Mesh(g,new THREE.MeshStandardMaterial({color:0x8bb3d9,roughness:.7})))}}const box=new THREE.Box3().setFromObject(root),center=box.getCenter(new THREE.Vector3()),size=box.getSize(new THREE.Vector3()),maxSize=Math.max(size.x,size.y,size.z)||1;root.position.sub(center);camera.near=Math.max(maxSize/1e4,.01);camera.far=Math.max(maxSize*4,camera.near+1);camera.position.z=maxSize*2.2;camera.updateProjectionMatrix();loading.style.display='none';resize()}catch(e){loading.style.display='none';error.textContent=e instanceof Error?e.message:${scriptValue(messages.fallback)}}
</script>`;

function modelPreviewBaseUrl(uri: string): string | undefined {
  try {
    const parsed = new URL(uri);
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? `${parsed.origin}/`
      : undefined;
  } catch {
    return undefined;
  }
}

export function Model3dFilePreview(props: { readonly uri: string; readonly name: string }) {
  const gt = useGT();
  const baseUrl = modelPreviewBaseUrl(props.uri);
  return (
    <WebView
      source={{
        html: htmlForModel(props.uri, props.name, {
          loading: gt("Loading 3D preview…"),
          download: gt("The 3D model could not be downloaded."),
          parserLoad: gt("The STEP parser could not be loaded."),
          parserParse: gt("The STEP model could not be parsed."),
          fallback: gt("The 3D model could not be loaded."),
        }),
        ...(baseUrl ? { baseUrl } : {}),
      }}
      originWhitelist={["*"]}
      allowFileAccess
      allowUniversalAccessFromFileURLs
      javaScriptEnabled
      style={{ flex: 1, backgroundColor: "#111318" }}
    />
  );
}
