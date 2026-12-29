import { BitReader, IVideoDecoder, YUVFrame, ZIGZAG, yuvToRGBA } from './VideoFrame';
import { MCBPC_I, MCBPC_P, CBPY, MVD, TCOEF } from './H263Tables';

const SIZES = [0, 0, 0, 0, 352, 288, 176, 144, 128, 96, 320, 240, 160, 120];
const DQUANT = [-1, -2, 1, 2];

const COS = new Float32Array(64);
for (let x = 0; x < 8; x++)
	for (let u = 0; u < 8; u++)
		COS[x * 8 + u] = (u ? 0.5 : Math.SQRT1_2 / 2) * Math.cos((2 * x + 1) * u * Math.PI / 16);
const tmp = new Float32Array(64);

function fail(): never {
	throw new Error('Invalid H.263 data');
}

function vlc(br: BitReader, t: number[]): number {
	let i = 0;
	while (i >= 0)
		i = t[i + br.bit()];
	const v = -1 - i;
	if (v === 9999)
		fail();
	return v;
}

function median(a: number, b: number, c: number): number {
	return Math.max(Math.min(a, b), Math.min(Math.max(a, b), c));
}

function idct(c: Int16Array, dst: Uint8ClampedArray, off: number, stride: number, intra: boolean, ac: boolean) {
	if (!ac) {
		const dc = Math.round(c[0] / 8);
		for (let y = 0; y < 8; y++, off += stride)
			for (let x = 0; x < 8; x++)
				dst[off + x] = intra ? dc : dst[off + x] + dc;
		return;
	}
	for (let y = 0; y < 64; y += 8) {
		for (let x = 0; x < 8; x++) {
			let s = 0;
			for (let u = 0; u < 8; u++)
				s += c[y + u] * COS[x * 8 + u];
			tmp[y + x] = s;
		}
	}
	for (let y = 0; y < 8; y++, off += stride) {
		for (let x = 0; x < 8; x++) {
			let s = 0;
			for (let v = 0; v < 8; v++)
				s += tmp[v * 8 + x] * COS[y * 8 + v];
			const r = Math.round(s);
			dst[off + x] = intra ? r : dst[off + x] + r;
		}
	}
}

function mc(dst: Uint8ClampedArray, src: Uint8ClampedArray, w: number, h: number,
	x: number, y: number, n: number, vx: number, vy: number): void {
	const sx = x + (vx >> 1), sy = y + (vy >> 1);
	const hx = vx & 1, hy = vy & 1;
	let o = y * w + x;
	for (let j = 0; j < n; j++, o += w) {
		const r0 = Math.min(Math.max(sy + j, 0), h - 1) * w;
		const r1 = Math.min(Math.max(sy + j + 1, 0), h - 1) * w;
		for (let i = 0; i < n; i++) {
			const c0 = Math.min(Math.max(sx + i, 0), w - 1);
			if (!hx && !hy) {
				dst[o + i] = src[r0 + c0];
				continue;
			}
			const c1 = Math.min(Math.max(sx + i + 1, 0), w - 1);
			if (hx && hy)
				dst[o + i] = (src[r0 + c0] + src[r0 + c1] + src[r1 + c0] + src[r1 + c1] + 2) >> 2;
			else
				dst[o + i] = (src[r0 + c0] + (hx ? src[r0 + c1] : src[r1 + c0]) + 1) >> 1;
		}
	}
}

// Sorenson Spark (H.263) decoder
export class H263Decoder implements IVideoDecoder {
	public width: number = 0;
	public height: number = 0;
	public hasAlpha: boolean = false;
	private frame: YUVFrame = null;
	private ref: YUVFrame = null;
	private pool: YUVFrame[] = [];
	private mvX: Int16Array;
	private mvY: Int16Array;
	private coef: Int16Array = new Int16Array(64);
	private br: BitReader;
	private version: number = 0;
	private quant: number = 0;

	public isKeyframe(data: Uint8Array): boolean {
		const br = new BitReader(data);
		br.pos = 30;
		const f = br.read(3);
		br.pos += f === 0 ? 16 : f === 1 ? 32 : 0;
		return br.read(2) === 0;
	}

	public decode(data: Uint8Array): boolean {
		if (!data.length)
			return !!this.frame;
		try {
			this.decodePicture(new BitReader(data));
			return true;
		} catch (e) {
			console.warn('[H263Decoder]', e);
			return false;
		}
	}

	public toRGBA(out: Uint8ClampedArray): void {
		yuvToRGBA(this.frame, null, this.width, this.height, out);
	}

	private decodePicture(br: BitReader): void {
		this.br = br;
		if (br.read(17) !== 1)
			fail();
		this.version = br.read(5);
		if (this.version > 1)
			fail();
		br.read(8);
		const f = br.read(3);
		if (f === 7)
			fail();
		const w = f < 2 ? br.read(f ? 16 : 8) : SIZES[f * 2];
		const h = f < 2 ? br.read(f ? 16 : 8) : SIZES[f * 2 + 1];
		const type = br.read(2);
		if (!w || !h || w > 4096 || h > 4096 || type === 3)
			fail();
		br.bit();
		this.quant = br.read(5);
		while (br.bit()) {
			br.read(8);
			if (br.pos > br.length)
				fail();
		}
		const mbW = (w + 15) >> 4, mbH = (h + 15) >> 4;
		if (w !== this.width || h !== this.height || !this.pool.length) {
			if (type)
				fail();
			this.width = w;
			this.height = h;
			this.pool = [new YUVFrame(mbW * 16, mbH * 16), new YUVFrame(mbW * 16, mbH * 16), new YUVFrame(mbW * 16, mbH * 16)];
			this.mvX = new Int16Array(mbW * mbH * 4);
			this.mvY = new Int16Array(mbW * mbH * 4);
			this.ref = this.frame = null;
		}
		if (type && !this.ref)
			fail();
		let dst = this.pool[0];
		for (let i = 0; i < 3; i++)
			if (this.pool[i] !== this.ref && this.pool[i] !== this.frame) {
				dst = this.pool[i];
				break;
			}
		const s = dst.stride, cs = s >> 1, bw = mbW * 2;

		for (let my = 0; my < mbH; my++) {
			for (let mx = 0; mx < mbW; mx++) {
				if (br.pos > br.length)
					fail();
				const base = my * 2 * bw + mx * 2;
				let skip = false, code = 0;
				for (;;) {
					if (type && br.bit()) {
						skip = true;
						break;
					}
					code = vlc(br, type ? MCBPC_P : MCBPC_I);
					if (code !== 63)
						break;
				}
				for (let b = 0; b < 4; b++) {
					this.mvX[base + (b >> 1) * bw + (b & 1)] = 0;
					this.mvY[base + (b >> 1) * bw + (b & 1)] = 0;
				}
				if (skip) {
					this.predict(dst, mx, my, base);
					continue;
				}
				const mt = code >> 2;
				if (mt === 2 || mt === 5)
					fail();
				const intra = mt === 3 || mt === 4;
				let cbpy = vlc(br, CBPY);
				if (!intra)
					cbpy ^= 15;
				if (mt === 1 || mt === 4)
					this.quant = Math.min(31, Math.max(1, this.quant + DQUANT[br.read(2)]));
				if (!intra) {
					const vx = this.readMV(this.mvX, base, mx, my, mbW);
					const vy = this.readMV(this.mvY, base, mx, my, mbW);
					for (let b = 0; b < 4; b++) {
						this.mvX[base + (b >> 1) * bw + (b & 1)] = vx;
						this.mvY[base + (b >> 1) * bw + (b & 1)] = vy;
					}
					this.predict(dst, mx, my, base);
				}
				const cbp = (cbpy << 2) | (code & 3);
				for (let b = 0; b < 6; b++) {
					const coded = !!((cbp >> (5 - b)) & 1);
					if (!coded && !intra)
						continue;
					this.readBlock(intra, coded);
					if (b < 4)
						idct(this.coef, dst.y, (my * 16 + (b >> 1) * 8) * s + mx * 16 + (b & 1) * 8, s, intra, coded);
					else
						idct(this.coef, b === 4 ? dst.u : dst.v, my * 8 * cs + mx * 8, cs, intra, coded);
				}
			}
		}
		this.frame = dst;
		if (type !== 2)
			this.ref = dst;
	}

	private readMV(mv: Int16Array, base: number, mx: number, my: number, mbW: number): number {
		const a = mx ? mv[base - 1] : 0;
		let pred = a;
		if (my) {
			const up = base - mbW * 2;
			pred = median(a, mv[up], mx < mbW - 1 ? mv[up + 2] : 0);
		}
		let v = pred + vlc(this.br, MVD) - 32;
		if (v < -32) v += 64;
		else if (v > 31) v -= 64;
		return v;
	}

	private predict(dst: YUVFrame, mx: number, my: number, base: number): void {
		const vx = this.mvX[base], vy = this.mvY[base], r = this.ref;
		mc(dst.y, r.y, dst.stride, dst.rows, mx * 16, my * 16, 16, vx, vy);
		const cx = (vx >> 1) | (vx & 1), cy = (vy >> 1) | (vy & 1);
		mc(dst.u, r.u, dst.stride >> 1, dst.rows >> 1, mx * 8, my * 8, 8, cx, cy);
		mc(dst.v, r.v, dst.stride >> 1, dst.rows >> 1, mx * 8, my * 8, 8, cx, cy);
	}

	private readBlock(intra: boolean, coded: boolean): void {
		const br = this.br, c = this.coef;
		c.fill(0);
		let i = 0;
		if (intra) {
			const dc = br.read(8);
			c[0] = (dc === 255 ? 128 : dc) * 8;
			i = 1;
		}
		if (!coded)
			return;
		const q = this.quant, add = (q - 1) | 1;
		let last = 0;
		while (!last) {
			const t = vlc(br, TCOEF);
			let level: number;
			if (t === 4095) {
				const n = this.version ? (br.bit() ? 11 : 7) : 8;
				last = br.bit();
				i += br.read(6);
				level = br.read(n);
				if (level & (1 << (n - 1)))
					level -= 1 << n;
			} else {
				last = t & 1024;
				i += (t >> 4) & 63;
				level = t & 15;
				if (br.bit())
					level = -level;
			}
			if (i > 63)
				fail();
			const v = Math.abs(level) * 2 * q + add;
			c[ZIGZAG[i++]] = level < 0 ? Math.max(-v, -2048) : Math.min(v, 2047);
		}
	}
}
