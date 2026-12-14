import * as THREE from 'three';

// A tile of value noise shared by all the worlds and the ring bands.
// A fixed seed keeps the same surface details across reloads.
let seed = 1729;
const pixels = Uint8Array.from({ length: 256 * 256 }, () => {
	seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
	return seed >>> 24;
});
const noise = new THREE.DataTexture(pixels, 256, 256, THREE.RedFormat);
noise.wrapS = noise.wrapT = THREE.RepeatWrapping;
noise.minFilter = noise.magFilter = THREE.LinearFilter;
noise.needsUpdate = true;
const common = `
varying vec3 p,n;
uniform sampler2D grain;
uniform float moon;
uniform vec3 warm,cold;
const vec3 light=vec3(-.78,.61,.13);
float noiseAt(vec2 q){return texture2D(grain,q/256.).r;}
float fbm(vec2 q){
 float f=0.;
 for(int i=0;i<6;i++){
  f+= (noiseAt(q)-.5)*pow(.51,float(i));
  q=mat2(1.62,-1.23,1.23,1.62)*q;
 }
 return f;
}
`;
const vertexShader = `
varying vec3 p,n;
void main(){
 p=position;
 n=normalMatrix*normal;
 gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);
}`;

export function worldMaterial() {
	return new THREE.ShaderMaterial({
		vertexShader,
		uniforms: {
			grain: { value: noise },
			moon: { value: 0 },
			warm: { value: new THREE.Vector3(1, 0.45, 0.19) },
			cold: { value: new THREE.Vector3(0.35, 0.2, 0.29) },
		},
		fragmentShader:
			common +
			`
 void main(){
  vec3 N=normalize(n);
  float d=dot(N,light);
  float edge=1.-max(N.z,0.);
  // Distort latitude with nested turbulence, then stretch the bands with the jet stream.
  vec2 uv=vec2(atan(p.x,p.z),asin(clamp(p.y,-1.,1.)));
  vec2 q=uv*vec2(4.,14.);
  float a=fbm(q);
  float swirl=fbm(q*2.2+a*2.8);
  float y=uv.y*6.+.15*a+.075*swirl;
  float veins=fbm(vec2(uv.x*6.,y*18.)+swirl*3.);
  float stripe=.55+.22*sin(y*5.)+.10*cos(y*13.)+.08*cos(y*29.)+.46*veins;
  vec3 base=mix(cold,warm,smoothstep(.12,.66,stripe));
  base=mix(base,vec3(1.,.89,.72),smoothstep(.59,1.05,stripe));
  base+=.12*a+.09*swirl+.065*veins;
  if(moon>.5){
    float land=fbm(uv*4.+a*1.4)+.4*swirl;
    base=mix(cold,warm,.54+land)+.13*a+.19*veins;
    d+=.15*swirl+.07*veins;
  }
  float sun=smoothstep(-.28,.92,d);
  vec3 dusk=vec3(.025,.023,.076);
  vec3 color=mix(dusk,base*(.67+.48*sun),smoothstep(-.32,.65,d));
  color+=base*.04;
  color+=vec3(.16,.21,.51)*pow(edge,2.2);
  color+=vec3(1.,.52,.19)*pow(edge,2.)*max(d,0.)*1.5;
  color+=vec3(.9,.85,1.)*pow(edge,8.)*(.35+.65*max(d,0.));
  color+=(noiseAt(gl_FragCoord.xy)-.5)*.028;
  gl_FragColor=vec4(color,1.);
 }`,
	});
}

export function rings(warm) {
	return new THREE.ShaderMaterial({
		vertexShader,
		side: THREE.DoubleSide,
		transparent: true,
		depthWrite: false,
		uniforms: { grain: { value: noise }, warm },
		fragmentShader:
			common +
			`
 void main(){
  float r=length(p.xy);
  float opacity=smoothstep(1.12,1.6,r)*(1.-smoothstep(2.25,2.38,r));
  float t=noiseAt(vec2(r*100.,1.))*.34+noiseAt(vec2(r*450.,5.))*.5+.16;
  opacity*=t*(.7+.3*sin(r*47.));
  opacity*=.12+.88*smoothstep(.02,.036,abs(r-1.91));
  opacity+=.8*(1.-smoothstep(.002,.007,abs(r-1.95)));
  opacity+=.55*(1.-smoothstep(.001,.005,abs(r-2.46)));
  opacity+=.32*(1.-smoothstep(.001,.004,abs(r-1.24)));
  opacity+=.65*exp(-abs(r-1.76)*40.);
  float side=smoothstep(-1.,1.,p.x);
  vec3 col=mix(vec3(1.,.95,.84),warm,.22+.48*side+.24*sin(r*12.));
  col*=1.1-.65*side*(1.-smoothstep(.3,1.38,abs(p.y)));
  gl_FragColor=vec4(col,clamp(opacity*1.25,0.,1.));
 }`,
	});
}

export function halo() {
	return new THREE.Mesh(
		new THREE.PlaneGeometry(4, 4),
		new THREE.ShaderMaterial({
			transparent: true,
			depthWrite: false,
			vertexShader,
			fragmentShader: `
 varying vec3 p;
 void main(){
 float d=max(0.,length(p.xy)-.99);
 float k=smoothstep(-1.,1.,dot(p.xy,vec2(-.78,.61)));
 vec3 c=mix(vec3(.24,.37,1.),vec3(1.,.52,.24),k);
 gl_FragColor=vec4(c,(.26*exp(-4.*d)+.66*exp(-24.*d))*(.36+.64*k)*(1.-smoothstep(.08,.26,d)));
 }`,
		}),
	);
}
