// Ported from the NihAV VP6 decoder (https://github.com/ruffle-rs/nihav-vp6).
// Copyright (c) 2021 Kostya Shishkov. MIT License, see THIRD_PARTY_LICENSES.

import { BitReader, IVideoDecoder, YUVFrame, ZIGZAG, yuvToRGBA } from './VideoFrame';
import * as T from './VP6Tables';

const EOB = 42;
const ADVANCED = 3;

// Macroblock modes in bitstream order
const M_NOMV = 0, M_INTRA = 1, M_MV = 2, M_NEAREST = 3, M_NEAR = 4;
const M_GNOMV = 5, M_GMV = 6, M_4MV = 7, M_GNEAREST = 8;
const REF = [1, 0, 1, 1, 1, 2, 2, 1, 2, 2];
const SUB_MODES = [M_NOMV, M_MV, M_NEAREST, M_NEAR];
const CAND = [-1, 0, 0, -1, -1, -1, -1, 1, -2, 0, 0, -2, -1, -2, -2, -1, -2, 1, -1, 2, -2, -2, -2, 2];

function fail(): never {
	throw new Error('Invalid VP6 data');
}

class BoolCoder {
	private data: Uint8Array;
	private pos: number;
	private value: number;
	private range: number = 255;
	private bits: number = 8;

	constructor(data: Uint8Array, start: number) {
		if (data.length - start < 3)
			fail();
		this.data = data;
		this.value = ((data[start] << 24) | (data[start + 1] << 16) | (data[start + 2] << 8) | data[start + 3]) >>> 0;
		this.pos = start + 4;
	}

	public read(prob: number): number {
		while (this.range < 128) {
			this.range <<= 1;
			this.value = (this.value << 1) >>> 0;
			if (--this.bits === 0) {
				this.value = (this.value | this.data[this.pos++]) >>> 0;
				this.bits = 8;
			}
		}
		const split = 1 + (((this.range - 1) * prob) >> 8);
		const big = split * 16777216;
		if (this.value < big) {
			this.range = split;
			return 0;
		}
		this.range -= split;
		this.value -= big;
		return 1;
	}

	public bool(): number {
		return this.read(128);
	}

	public readBits(n: number): number {
		let v = 0;
		for (let i = 0; i < n; i++)
			v = (v << 1) | this.read(128);
		return v;
	}

	public readProb(): number {
		return (this.readBits(7) << 1) || 1;
	}
}

function pw(a: number, b: number): number {
	return ((a * b) >> 8) || 1;
}

interface HuffNode { w: number; sym: number; c0: HuffNode; c1: HuffNode; }

// Tree stored as pairs of children; negative entries are leaves
function buildHuff(weights: number[]): number[] {
	const nodes: HuffNode[] = [];
	for (let s = weights.length - 1; s >= 0; s--) {
		let p = 0;
		while (p < nodes.length && nodes[p].w <= weights[s]) p++;
		nodes.splice(p, 0, { w: weights[s], sym: s, c0: null, c1: null });
	}
	while (nodes.length > 1) {
		const c0 = nodes.shift(), c1 = nodes.shift();
		const n: HuffNode = { w: c0.w + c1.w, sym: -1, c0, c1 };
		let p = 0;
		while (p < nodes.length && nodes[p].w < n.w) p++;
		nodes.splice(p, 0, n);
	}
	const tree: number[] = [];
	const emit = (n: HuffNode): number => {
		if (n.sym >= 0)
			return -1 - n.sym;
		const i = tree.length;
		tree.push(0, 0);
		tree[i] = emit(n.c0);
		tree[i + 1] = emit(n.c1);
		return i;
	};
	emit(nodes[0]);
	return tree;
}

function coeffHuff(p: Uint8Array, o: number): number[] {
	const q = (i: number) => p[o + i];
	const n = (i: number) => 255 - p[o + i];
	const w: number[] = [];
	w[11] = pw(q(0), q(1));
	w[0] = pw(q(0), n(1));
	w[1] = pw(n(0), q(2));
	const lv = pw(n(0), n(2)), two = pw(lv, q(3)), hl = pw(lv, n(3));
	w[2] = pw(two, q(4));
	const r34 = pw(two, n(4));
	w[3] = pw(r34, q(5));
	w[4] = pw(r34, n(5));
	const c1 = pw(hl, q(6)), c34 = pw(hl, n(6));
	w[5] = pw(c1, q(7));
	w[6] = pw(c1, n(7));
	const c3 = pw(c34, q(8)), c4 = pw(c34, n(8));
	w[7] = pw(c3, q(9));
	w[8] = pw(c3, n(9));
	w[9] = pw(c4, q(10));
	w[10] = pw(c4, n(10));
	return buildHuff(w);
}

function runHuff(p: Uint8Array, o: number): number[] {
	const q = (i: number) => p[o + i];
	const n = (i: number) => 255 - p[o + i];
	const w: number[] = [];
	let r = pw(q(0), q(1));
	w[0] = pw(r, q(2));
	w[1] = pw(r, n(2));
	r = pw(q(0), n(1));
	w[2] = pw(r, q(3));
	w[3] = pw(r, n(3));
	r = pw(n(0), q(4));
	w[8] = pw(n(0), n(4));
	const r1 = pw(r, q(5)), r2 = pw(r, n(5));
	w[4] = pw(r1, q(6));
	w[5] = pw(r1, n(6));
	w[6] = pw(r2, q(7));
	w[7] = pw(r2, n(7));
	return buildHuff(w);
}

function readHuff(br: BitReader, tree: number[]): number {
	let i = 0;
	while (i >= 0)
		i = tree[i + br.bit()];
	return -1 - i;
}

function readEobRun(br: BitReader): number {
	const v = br.read(2);
	if (v < 2) return v;
	if (v === 2) return br.read(2) + 2;
	return br.bit() ? br.read(6) + 10 : br.read(2) + 6;
}

function readHuffCoeff(br: BitReader, tree: number[]): number {
	const tok = readHuff(br, tree);
	if (tok === 0) return 0;
	if (tok > 10) return 0x10000;
	const v = tok < 5 ? tok : T.VP56_COEF_BASE[tok - 5] + br.read(T.VP6_COEF_ADD_BITS[tok - 5]);
	return br.bit() ? -v : v;
}

const tmp = new Int32Array(64);

function mul(a: number, b: number): number {
	return (a * b) >> 16;
}

function idctStep(s: Int16Array | Int32Array, so: number, d: Int16Array | Int32Array, dO: number,
	st: number, bias: number, sh: number): void {
	const s0 = s[so], s1 = s[so + st], s2 = s[so + 2 * st], s3 = s[so + 3 * st];
	const s4 = s[so + 4 * st], s5 = s[so + 5 * st], s6 = s[so + 6 * st], s7 = s[so + 7 * st];
	let a = mul(64277, s1) + mul(12785, s7);
	let b = mul(12785, s1) - mul(64277, s7);
	let c = mul(54491, s3) + mul(36410, s5);
	let dd = mul(54491, s5) - mul(36410, s3);
	const a1 = mul(46341, a - c);
	const b1 = mul(46341, b - dd);
	c = a + c;
	dd = b + dd;
	const e = mul(46341, s0 + s4) + bias;
	let f = mul(46341, s0 - s4) + bias;
	let g = mul(60547, s2) + mul(25080, s6);
	let h = mul(25080, s2) - mul(60547, s6);
	const e1 = e - g;
	g = e + g;
	a = f + a1;
	f = f - a1;
	b = b1 - h;
	h = b1 + h;
	d[dO] = (g + c) >> sh;
	d[dO + 7 * st] = (g - c) >> sh;
	d[dO + st] = (a + h) >> sh;
	d[dO + 2 * st] = (a - h) >> sh;
	d[dO + 3 * st] = (e1 + dd) >> sh;
	d[dO + 4 * st] = (e1 - dd) >> sh;
	d[dO + 5 * st] = (f + b) >> sh;
	d[dO + 6 * st] = (f - b) >> sh;
}

function putBlock(c: Int16Array, dst: Uint8ClampedArray, off: number, stride: number, intra: boolean, ac: boolean) {
	if (ac) {
		for (let i = 0; i < 64; i += 8)
			idctStep(c, i, tmp, i, 1, 0, 0);
		for (let i = 0; i < 8; i++)
			idctStep(tmp, i, c, i, 8, 8, 4);
		for (let y = 0; y < 8; y++, off += stride)
			for (let x = 0; x < 8; x++)
				dst[off + x] = c[y * 8 + x] + (intra ? 128 : dst[off + x]);
	} else {
		const dc = (mul(46341, mul(46341, c[0])) + 8) >> 4;
		for (let y = 0; y < 8; y++, off += stride)
			for (let x = 0; x < 8; x++)
				dst[off + x] = dc + (intra ? 128 : dst[off + x]);
	}
}

function modeProb(p: number, total: number): number {
	return ((255 * p) / (1 + total)) | 0;
}

function bicubic(s: Uint8ClampedArray, o: number, st: number, c: number): number {
	const k = T.VP6_BICUBIC_COEFFS;
	return (s[o - st] * k[c] + s[o] * k[c + 1] + s[o + st] * k[c + 2] + s[o + 2 * st] * k[c + 3] + 64) >> 7;
}

function bilinear(a: number, b: number, c: number): number {
	return (a * (8 - c) + b * c + 4) >> 3;
}

// Decodes one VP6 stream (color or alpha)
class VP6Stream {
	public frame: YUVFrame = null;
	public mbW: number = 0;
	public mbH: number = 0;
	private golden: YUVFrame = null;
	private pool: YUVFrame[] = [];

	private version: number = 0;
	private profile: number = 0;
	private intra: boolean = false;
	private isGolden: boolean = false;
	private loopMode: number = 0;
	private doPM: boolean = false;
	private autoPM: boolean = false;
	private varThresh: number = 0;
	private mvThresh: number = 0;
	private useBicubic: boolean = false;
	private filter: number = 0;
	private loopStr: number = 0;

	// mv models: [nz, sign, tree x7, raw x8] per component
	private mvP: Uint8Array = new Uint8Array(34);
	private dcP: Uint8Array = new Uint8Array(22);
	private dcTok: Uint8Array = new Uint8Array(30);
	private acP: Uint8Array = new Uint8Array(396); // [mode][plane][band][11]
	private runP: Uint8Array = new Uint8Array(28);
	private xmit: Uint8Array = new Uint8Array(60);
	private modeP: Uint8Array = new Uint8Array(300);
	private scan: number[] = ZIGZAG.slice();
	private scanOrder: number[] = [];
	private huffDC: number[][] = [];
	private huffAC: number[][] = [];
	private huffRun: number[][] = [];

	private bc: BoolCoder;
	private cbc: BoolCoder;
	private hbr: BitReader;
	private coef: Int16Array = new Int16Array(64);
	private dcQ: number = 0;
	private acQ: number = 0;
	private lastMode: number = 0;
	private mbRef: Uint8Array;
	private mbX: Int16Array;
	private mbY: Int16Array;
	private topCtx: Uint8Array[] = [];
	private leftCtx: number[] = [0, 0, 0, 0];
	private topDC: Int16Array[] = [];
	private topRef: Uint8Array[] = [];
	private leftDC: number[] = [0, 0, 0, 0];
	private leftRef: number = 0;
	private lastDC: number[] = [];
	private dcRun: number[] = [0, 0];
	private acRun: number[] = [0, 0];
	private pred: number[] = [0, 0, 0, 0, 0, 0, 0];
	private mc: Uint8ClampedArray = new Uint8ClampedArray(16 * 14);
	private mcTmp: Uint8ClampedArray = new Uint8ClampedArray(16 * 11);
	private subX: number[] = [0, 0, 0, 0];
	private subY: number[] = [0, 0, 0, 0];
	private subM: number[] = [0, 0, 0, 0];

	public decode(src: Uint8Array): void {
		if (src.length < 4)
			fail();
		const intra = this.intra = !(src[0] & 0x80);
		const quant = (src[0] >> 1) & 63;
		let multi = !!(src[0] & 1);
		let pos = 1;
		if (intra) {
			this.version = src[1] >> 3;
			this.profile = (src[1] >> 1) & 3;
			if (this.version < 6 || this.version > 8 || (this.profile !== 0 && this.profile !== ADVANCED))
				fail();
			if (src[1] & 1)
				throw new Error('Interlaced VP6 is not supported');
			pos = 2;
		} else if (!this.frame) {
			fail();
		}
		let offset = 0;
		if (multi || this.profile === 0) {
			offset = (src[pos] << 8) | src[pos + 1];
			pos += 2;
			if (offset >= src.length)
				fail();
			multi = true;
		}
		const bc = this.bc = new BoolCoder(src, pos);
		this.loopMode = 0;
		this.isGolden = true;
		if (intra) {
			const h = bc.readBits(8), w = bc.readBits(8);
			bc.readBits(16);
			bc.readBits(2);
			if (!w || !h)
				fail();
			if (w !== this.mbW || h !== this.mbH)
				this.resize(w, h);
		} else {
			this.isGolden = !!bc.bool();
			if (this.profile === ADVANCED) {
				this.loopMode = bc.bool();
				if (this.loopMode)
					this.loopMode += bc.bool();
				if (this.version === 8)
					this.doPM = !!bc.bool();
			}
		}
		if (this.profile === ADVANCED && (intra || this.doPM)) {
			this.autoPM = !!bc.bool();
			if (this.autoPM) {
				this.varThresh = bc.readBits(5) << (this.version !== 8 ? 5 : 0);
				this.mvThresh = bc.readBits(3);
			} else {
				this.useBicubic = !!bc.bool();
			}
			this.filter = this.version === 8 ? bc.readBits(4) : 16;
		}
		const huff = !!bc.bool();

		this.cbc = bc;
		this.hbr = null;
		if (multi) {
			if (huff)
				this.hbr = new BitReader(src, offset);
			else
				this.cbc = new BoolCoder(src, offset);
		}

		if (intra) {
			for (let i = 0; i < 2; i++) {
				const o = i * 17;
				this.mvP[o] = T.NZ_PROBS[i];
				this.mvP[o + 1] = 128;
				this.mvP.set(T.TREE_PROBS.slice(i * 7, i * 7 + 7), o + 2);
				this.mvP.set(T.RAW_PROBS.slice(i * 8, i * 8 + 8), o + 9);
			}
			this.runP.set(T.ZERO_RUN_PROBS);
			this.scan = ZIGZAG.slice();
			this.scanOrder = T.VP6_DEFAULT_SCAN_ORDER.slice();
			this.xmit.set(T.DEFAULT_XMITTED_PROBS);
		} else {
			this.readModeModels(bc);
			this.readMVModels(bc);
		}
		this.readCoeffModels(bc);
		if (huff) {
			for (let i = 0; i < 2; i++) {
				this.huffDC[i] = coeffHuff(this.dcP, i * 11);
				this.huffRun[i] = runHuff(this.runP, i * 14);
			}
			for (let i = 0; i < 36; i++)
				this.huffAC[i] = coeffHuff(this.acP, i * 11);
		}

		this.dcQ = T.VP56_DC_QUANTS[quant] * 4;
		this.acQ = T.VP56_AC_QUANTS[quant] * 4;
		this.loopStr = T.VP56_FILTER_LIMITS[quant];
		this.lastMode = M_NOMV;
		this.dcRun[0] = this.dcRun[1] = this.acRun[0] = this.acRun[1] = 0;
		for (let i = 0; i < 3; i++)
			this.topCtx[i].fill(0);
		this.topRef[0].fill(9);
		this.topRef[1].fill(9);
		this.lastDC = [0, 128, 128, 0, 0, 0, 0, 0, 0];

		let dst: YUVFrame = null;
		for (let i = 0; i < this.pool.length; i++)
			if (this.pool[i] !== this.frame && this.pool[i] !== this.golden) {
				dst = this.pool[i];
				break;
			}

		for (let my = 0; my < this.mbH; my++) {
			this.leftCtx[0] = this.leftCtx[1] = this.leftCtx[2] = this.leftCtx[3] = 0;
			this.leftRef = 9;
			for (let mx = 0; mx < this.mbW; mx++)
				this.decodeMB(dst, mx, my);
		}
		this.frame = dst;
		if (this.isGolden)
			this.golden = dst;
	}

	private resize(w: number, h: number): void {
		this.mbW = w;
		this.mbH = h;
		this.frame = this.golden = null;
		this.pool = [new YUVFrame(w * 16, h * 16), new YUVFrame(w * 16, h * 16), new YUVFrame(w * 16, h * 16)];
		this.mbRef = new Uint8Array(w * h);
		this.mbX = new Int16Array(w * h);
		this.mbY = new Int16Array(w * h);
		for (let i = 0; i < 3; i++) {
			this.topCtx[i] = new Uint8Array(w * 2);
			this.topDC[i] = new Int16Array(w * 2);
		}
		this.topRef = [new Uint8Array(w * 2), new Uint8Array(w)];
	}

	private readModeModels(bc: BoolCoder): void {
		const x = this.xmit;
		for (let ctx = 0; ctx < 3; ctx++) {
			const o = ctx * 20;
			if (bc.read(174)) {
				const idx = (ctx * 16 + bc.readBits(4)) * 20;
				for (let i = 0; i < 20; i++)
					x[o + (i ^ 1)] = T.VP56_MODE_VQ[idx + i];
			}
			if (bc.read(254)) {
				for (let i = 0; i < 20; i++) {
					if (!bc.read(205))
						continue;
					const sign = bc.bool();
					let diff: number;
					if (!bc.read(171))
						diff = bc.read(83) ? 1 : 2;
					else if (!bc.read(199))
						diff = bc.read(140) ? 3 : bc.read(125) ? 4 : bc.read(104) ? 5 : 6;
					else
						diff = bc.readBits(7);
					diff *= 4;
					const k = o + (i ^ 1);
					const v = x[k] + (sign ? -diff : diff);
					x[k] = v < 0 ? 0 : v > 255 ? 255 : v;
				}
			}
		}
		const m = this.modeP;
		const cnt: number[] = [];
		for (let ctx = 0; ctx < 3; ctx++) {
			const o = ctx * 20;
			for (let mode = 0; mode < 10; mode++) {
				let total = 0;
				for (let i = 0; i < 10; i++) {
					cnt[i] = i === mode ? 0 : 100 * x[o + i * 2];
					total += cnt[i];
				}
				const p = (ctx * 10 + mode) * 10;
				m[p + 9] = 255 - modeProb(x[o + mode * 2 + 1], x[o + mode * 2] + x[o + mode * 2 + 1]);
				const i0 = cnt[0] + cnt[2], i1 = cnt[3] + cnt[4];
				const g0 = cnt[5] + cnt[6], g1 = cnt[8] + cnt[9];
				const mix = cnt[1] + cnt[7];
				m[p] = 1 + modeProb(i0 + i1, total);
				m[p + 1] = 1 + modeProb(i0, i0 + i1);
				m[p + 2] = 1 + modeProb(mix, mix + g0 + g1);
				m[p + 3] = 1 + modeProb(cnt[0], i0);
				m[p + 4] = 1 + modeProb(cnt[3], i1);
				m[p + 5] = 1 + modeProb(cnt[1], mix);
				m[p + 6] = 1 + modeProb(g0, g0 + g1);
				m[p + 7] = 1 + modeProb(cnt[5], g0);
				m[p + 8] = 1 + modeProb(cnt[8], g1);
			}
		}
	}

	private readMVModels(bc: BoolCoder): void {
		const m = this.mvP;
		for (let c = 0; c < 2; c++) {
			if (bc.read(T.HAS_NZ_PROB[c])) m[c * 17] = bc.readProb();
			if (bc.read(T.HAS_SIGN_PROB[c])) m[c * 17 + 1] = bc.readProb();
		}
		for (let c = 0; c < 2; c++)
			for (let i = 0; i < 7; i++)
				if (bc.read(T.HAS_TREE_PROB[c * 7 + i])) m[c * 17 + 2 + i] = bc.readProb();
		for (let c = 0; c < 2; c++)
			for (let i = 0; i < 8; i++)
				if (bc.read(T.HAS_RAW_PROB[c * 8 + i])) m[c * 17 + 9 + i] = bc.readProb();
	}

	private readCoeffModels(bc: BoolCoder): void {
		const def: number[] = [128, 128, 128, 128, 128, 128, 128, 128, 128, 128, 128];
		for (let p = 0; p < 2; p++)
			for (let i = 0; i < 11; i++) {
				if (bc.read(T.HAS_COEF_PROBS[p * 11 + i]))
					this.dcP[p * 11 + i] = def[i] = bc.readProb();
				else if (this.intra)
					this.dcP[p * 11 + i] = def[i];
			}
		// Custom scan order persists until the next keyframe
		if (bc.bool()) {
			const order = this.scanOrder;
			for (let i = 1; i < 64; i++)
				if (bc.read(T.HAS_SCAN_UPD_PROBS[i]))
					order[i] = bc.readBits(4);
			let k = 1;
			for (let band = 0; band < 16; band++)
				for (let i = 1; i < 64; i++)
					if (order[i] === band)
						this.scan[k++] = ZIGZAG[i];
		}
		for (let i = 0; i < 28; i++)
			if (bc.read(T.HAS_ZERO_RUN_PROBS[i]))
				this.runP[i] = bc.readProb();
		for (let i = 0; i < 396; i++) {
			if (bc.read(T.VP6_AC_PROBS[i]))
				this.acP[i] = def[i % 11] = bc.readProb();
			else if (this.intra)
				this.acP[i] = def[i % 11];
		}
		for (let p = 0; p < 2; p++)
			for (let i = 0; i < 3; i++)
				for (let k = 0; k < 5; k++) {
					const w = (k * 3 + i) * 2;
					const v = ((this.dcP[p * 11 + k] * T.VP6_DC_WEIGHTS[w] + 128) >> 8) + T.VP6_DC_WEIGHTS[w + 1];
					this.dcTok[(p * 3 + i) * 5 + k] = v < 1 ? 1 : v > 255 ? 255 : v;
				}
	}

	private readMV(c: number): number {
		const bc = this.bc, m = this.mvP, o = c * 17;
		let v = 0;
		if (!bc.read(m[o])) {
			const t = o + 2;
			if (!bc.read(m[t]))
				v = bc.read(m[t + 1]) ? 2 + bc.read(m[t + 3]) : bc.read(m[t + 2]);
			else
				v = bc.read(m[t + 4]) ? 6 + bc.read(m[t + 6]) : 4 + bc.read(m[t + 5]);
		} else {
			const r = o + 9;
			for (let i = 0; i < 7; i++) {
				const b = T.LONG_VECTOR_ORDER[i];
				v |= bc.read(m[r + b]) << b;
			}
			v |= (v & 0xf0) ? bc.read(m[r + 3]) << 3 : 8;
		}
		return v && bc.read(m[o + 1]) ? -v : v;
	}

	private findPred(mx: number, my: number, ref: number): number {
		const p = this.pred;
		p[0] = p[1] = p[2] = p[3] = p[4] = p[5] = 0;
		let n = 0;
		for (let i = 0; i < 12; i++) {
			const cy = my + CAND[i * 2], cx = mx + CAND[i * 2 + 1];
			if (cx < 0 || cy < 0 || cx >= this.mbW)
				continue;
			const k = cy * this.mbW + cx;
			const x = this.mbX[k], y = this.mbY[k];
			if (this.mbRef[k] !== ref || (!x && !y))
				continue;
			if (!n) {
				p[0] = x; p[1] = y;
				n = 1;
				if (i < 2) { p[4] = x; p[5] = y; }
			} else if (x !== p[0] || y !== p[1]) {
				p[2] = x; p[3] = y;
				return 2;
			}
		}
		return n;
	}

	private readMode(ctx: number): number {
		const bc = this.bc, m = this.modeP, p = (ctx * 10 + this.lastMode) * 10;
		if (!bc.read(m[p + 9])) {
			if (!bc.read(m[p]))
				this.lastMode = bc.read(m[p + 1]) ? 3 + bc.read(m[p + 4]) : bc.read(m[p + 3]) * 2;
			else if (!bc.read(m[p + 2]))
				this.lastMode = bc.read(m[p + 5]) ? M_4MV : M_INTRA;
			else
				this.lastMode = bc.read(m[p + 6]) ? 8 + bc.read(m[p + 8]) : 5 + bc.read(m[p + 7]);
		}
		return this.lastMode;
	}

	private readToken(p: Uint8Array, o: number, p34: number, dc: boolean, nnz: boolean): number {
		const bc = this.cbc;
		if (nnz && !bc.read(p[o]))
			return dc || bc.read(p[o + 1]) ? 0 : EOB;
		if (!bc.read(p[o + 2])) return 1;
		if (!bc.read(p[o + 3])) return bc.read(p[o + 4]) ? 3 + bc.read(p34) : 2;
		return 5;
	}

	private expand(p: Uint8Array, o: number, tok: number): number {
		const bc = this.cbc;
		if (tok === 0) return 0;
		let v = tok;
		if (tok === 5) {
			let cat: number;
			if (!bc.read(p[o + 6])) cat = bc.read(p[o + 7]);
			else cat = bc.read(p[o + 8]) ? 4 + bc.read(p[o + 10]) : 2 + bc.read(p[o + 9]);
			let add = 0;
			for (let i = cat * 12; T.VP56_COEF_ADD_PROBS[i] !== 128; i++)
				add = (add << 1) | bc.read(T.VP56_COEF_ADD_PROBS[i]);
			v = T.VP56_COEF_BASE[cat] + add;
		}
		return bc.bool() ? -v : v;
	}

	private readRun(o: number): number {
		const bc = this.cbc, p = this.runP;
		if (!bc.read(p[o]))
			return bc.read(p[o + 1]) ? 2 + bc.read(p[o + 3]) : bc.read(p[o + 2]);
		if (!bc.read(p[o + 4]))
			return bc.read(p[o + 5]) ? 6 + bc.read(p[o + 7]) : 4 + bc.read(p[o + 6]);
		let v = 8;
		for (let i = 0; i < 6; i++)
			v += bc.read(p[o + 8 + i]) << i;
		return v;
	}

	// Returns true when AC coefficients may be present
	private readBlock(plane: number, ctx: number, col: number): boolean {
		const c = this.coef;
		c.fill(0);
		const pl = plane ? 1 : 0;
		let idx = 1, last: number;
		if (this.hbr) {
			const br = this.hbr;
			if (br.pos > br.length + 64)
				fail();
			last = 0;
			if (!this.dcRun[pl]) {
				last = readHuffCoeff(br, this.huffDC[pl]);
				if (last === 0x10000)
					return false;
				c[0] = last;
				if (!last)
					this.dcRun[pl] = readEobRun(br);
			} else {
				this.dcRun[pl]--;
			}
			if (this.acRun[pl] > 0) {
				this.acRun[pl]--;
				return false;
			}
			while (idx < 64) {
				const band = Math.min(T.VP6_IDX_TO_AC_BAND[idx], 3);
				const mode = Math.min(Math.abs(last), 2);
				const v = readHuffCoeff(br, this.huffAC[(mode * 2 + pl) * 6 + band]);
				if (v === 0x10000) {
					if (idx === 1)
						this.acRun[pl] = readEobRun(br);
					break;
				}
				c[this.scan[idx++]] = v * this.acQ;
				last = v;
				if (!v) {
					const r = readHuff(br, this.huffRun[idx >= 7 ? 1 : 0]);
					idx += r < 8 ? r : br.read(6) + 8;
					if (idx > 64)
						fail();
				}
			}
			return true;
		}
		const top = this.topCtx[plane];
		const dco = pl * 11;
		const tok = this.readToken(this.dcTok, (pl * 3 + top[col] + this.leftCtx[ctx]) * 5, this.dcP[dco + 5], true, true);
		last = c[0] = this.expand(this.dcP, dco, tok);
		while (idx < 64) {
			const o = ((Math.min(Math.abs(last), 2) * 2 + pl) * 6 + T.VP6_IDX_TO_AC_BAND[idx]) * 11;
			const t = this.readToken(this.acP, o, this.acP[o + 5], false, idx === 1 || last !== 0);
			if (t === EOB)
				break;
			last = this.expand(this.acP, o, t);
			c[this.scan[idx++]] = last * this.acQ;
			if (!last) {
				idx += this.readRun(idx >= 7 ? 14 : 0);
				if (idx > 64)
					fail();
			}
		}
		top[col] = this.leftCtx[ctx] = c[0] ? 1 : 0;
		return true;
	}

	private predictDC(blk: number, col: number, ref: number): void {
		const plane = blk < 4 ? 0 : blk - 3;
		const dcs = this.topDC[plane];
		const refs = this.topRef[plane ? 1 : 0];
		const li = blk < 4 ? blk >> 1 : blk - 2;
		let pred = 0, n = 0;
		if (blk === 1 || blk === 3 || this.leftRef === ref) {
			pred += this.leftDC[li];
			n++;
		}
		if (refs[col] === ref) {
			pred += dcs[col];
			n++;
		}
		if (!n)
			pred = this.lastDC[ref * 3 + plane];
		else if (n === 2)
			pred = (pred / 2) | 0;
		const dc = (this.coef[0] += pred);
		if (blk !== 4)
			refs[col] = ref;
		if (blk === 5)
			this.leftRef = ref;
		this.leftDC[li] = dcs[col] = this.lastDC[ref * 3 + plane] = dc;
		this.coef[0] = dc * this.dcQ;
	}

	private decodeMB(dst: YUVFrame, mx: number, my: number): void {
		const p = this.pred;
		let mode = M_INTRA, vx = 0, vy = 0;
		if (!this.intra) {
			const n = this.findPred(mx, my, 1);
			mode = this.readMode((n + 1) % 3);
			if (REF[mode] === 2)
				this.findPred(mx, my, 2);
			switch (mode) {
				case M_MV:
				case M_GMV:
					vx = p[4] + this.readMV(0);
					vy = p[5] + this.readMV(1);
					break;
				case M_NEAREST:
				case M_GNEAREST:
					vx = p[0]; vy = p[1];
					break;
				case M_NEAR:
				case 9:
					vx = p[2]; vy = p[3];
					break;
				case M_4MV:
					for (let i = 0; i < 4; i++)
						this.subM[i] = SUB_MODES[this.bc.readBits(2)];
					for (let i = 0; i < 4; i++) {
						const sm = this.subM[i];
						let sx = 0, sy = 0;
						if (sm === M_MV) { sx = p[4] + this.readMV(0); sy = p[5] + this.readMV(1); } else if (sm === M_NEAREST) { sx = p[0]; sy = p[1]; } else if (sm === M_NEAR) { sx = p[2]; sy = p[3]; }
						this.subX[i] = sx;
						this.subY[i] = sy;
					}
					vx = this.subX[3]; vy = this.subY[3];
					break;
				case M_GNOMV:
					break;
			}
		}
		const ref = REF[mode];
		const k = my * this.mbW + mx;
		this.mbRef[k] = ref;
		this.mbX[k] = vx;
		this.mbY[k] = vy;
		const intra = mode === M_INTRA;

		if (!intra) {
			const src = ref === 1 ? this.frame : this.golden;
			let cx = vx, cy = vy;
			if (mode === M_4MV) {
				cx = cy = 0;
				for (let i = 0; i < 4; i++) {
					this.mcBlock(dst.y, src.y, dst.stride, dst.rows, mx * 16 + (i & 1) * 8, my * 16 + (i >> 1) * 8,
						this.subX[i], this.subY[i], true);
					cx += this.subX[i];
					cy += this.subY[i];
				}
				cx = (cx + (cx >= 0 ? 2 : 1)) >> 2;
				cy = (cy + (cy >= 0 ? 2 : 1)) >> 2;
			} else {
				for (let i = 0; i < 4; i++)
					this.mcBlock(dst.y, src.y, dst.stride, dst.rows, mx * 16 + (i & 1) * 8, my * 16 + (i >> 1) * 8, vx, vy, true);
			}
			this.mcBlock(dst.u, src.u, dst.stride >> 1, dst.rows >> 1, mx * 8, my * 8, cx, cy, false);
			this.mcBlock(dst.v, src.v, dst.stride >> 1, dst.rows >> 1, mx * 8, my * 8, cx, cy, false);
		}

		for (let b = 0; b < 4; b++) {
			const col = mx * 2 + (b & 1);
			const ac = this.readBlock(0, b >> 1, col);
			this.predictDC(b, col, ref);
			putBlock(this.coef, dst.y, (my * 16 + (b >> 1) * 8) * dst.stride + col * 8, dst.stride, intra, ac);
		}
		for (let b = 4; b < 6; b++) {
			const ac = this.readBlock(b - 3, b - 2, mx);
			this.predictDC(b, mx, ref);
			const s = dst.stride >> 1;
			putBlock(this.coef, b === 4 ? dst.u : dst.v, my * 8 * s + mx * 8, s, intra, ac);
		}
	}

	private loopFilter(off: number, step: number, stride: number): void {
		const d = this.mc, lim = this.loopStr;
		for (let i = 0; i < 12; i++, off += stride) {
			const a = d[off - 2 * step], b = d[off - step], c = d[off], e = d[off + step];
			let diff = ((a - e) + 3 * (c - b) + 4) >> 3;
			const ad = Math.abs(diff);
			if (ad >= 2 * lim)
				continue;
			if (ad >= lim)
				diff = diff < 0 ? -diff - 2 * lim : -diff + 2 * lim;
			if (diff) {
				d[off - step] = b + diff;
				d[off] = c - diff;
			}
		}
	}

	private mcBlock(dst: Uint8ClampedArray, src: Uint8ClampedArray, w: number, h: number,
		x: number, y: number, vx: number, vy: number, luma: boolean): void {
		const sh = luma ? 2 : 3;
		const sx = vx >> sh, sy = vy >> sh;
		const fx = luma ? (vx & 3) << 1 : vx & 7;
		const fy = luma ? (vy & 3) << 1 : vy & 7;
		const t = this.mc;
		// Window is anchored on the truncated vector
		const tx = (vx / (1 << sh)) | 0, ty = (vy / (1 << sh)) | 0;
		const bx = x + tx - 2, by = y + ty - 2;
		const inside = bx >= 0 && by >= 0 && bx + 12 <= w && by + 12 <= h;
		for (let j = 0; j < 12; j++) {
			let yy = by + j;
			yy = yy < 0 ? 0 : yy >= h ? h - 1 : yy;
			const so = yy * w;
			if (inside) {
				for (let i = 0; i < 12; i++)
					t[j * 16 + i] = src[so + bx + i];
			} else {
				for (let i = 0; i < 12; i++) {
					const xx = bx + i;
					t[j * 16 + i] = src[so + (xx < 0 ? 0 : xx >= w ? w - 1 : xx)];
				}
			}
		}
		if (this.loopMode) {
			if (tx & 7)
				this.loopFilter(10 - (tx & 7), 1, 16);
			if (ty & 7)
				this.loopFilter((10 - (ty & 7)) * 16, 16, 1);
		}
		let o = y * w + x;
		let s = 34 + (sx - tx) + (sy - ty) * 16;
		const s0 = s;
		if (!fx && !fy) {
			for (let j = 0; j < 8; j++, o += w, s += 16)
				for (let i = 0; i < 8; i++)
					dst[o + i] = t[s + i];
			return;
		}
		let bic = luma && this.useBicubic;
		if (luma && this.profile === ADVANCED && this.autoPM) {
			const lim = 1 << (this.mvThresh + 1);
			if (Math.abs(vx) <= lim && Math.abs(vy) <= lim) {
				const vo = 34;
				let sum = 0, sq = 0;
				for (let j = 0; j < 8; j += 2)
					for (let i = 0; i < 8; i += 2) {
						const v = t[vo + j * 16 + i];
						sum += v;
						sq += v * v;
					}
				if (((sq * 16 - sum * sum) >> 8) >= this.varThresh)
					bic = true;
			}
		}
		if (bic) {
			const ch = (this.filter * 8 + fx) * 4, cv = (this.filter * 8 + fy) * 4;
			if (!fy || !fx) {
				const st = fy ? 16 : 1, cc = fy ? cv : ch;
				for (let j = 0; j < 8; j++, o += w, s += 16)
					for (let i = 0; i < 8; i++)
						dst[o + i] = bicubic(t, s + i, st, cc);
			} else {
				const b = this.mcTmp;
				for (let j = 0; j < 11; j++)
					for (let i = 0; i < 8; i++)
						b[j * 16 + i] = bicubic(t, s0 - 16 + j * 16 + i, 1, ch);
				for (let j = 0; j < 8; j++, o += w)
					for (let i = 0; i < 8; i++)
						dst[o + i] = bicubic(b, 16 + j * 16 + i, 16, cv);
			}
		} else if (!fy || !fx) {
			const st = fy ? 16 : 1, f = fy || fx;
			for (let j = 0; j < 8; j++, o += w, s += 16)
				for (let i = 0; i < 8; i++)
					dst[o + i] = bilinear(t[s + i], t[s + i + st], f);
		} else {
			for (let i = 0; i < 8; i++) {
				let prev = bilinear(t[s0 + i], t[s0 + 1 + i], fx);
				for (let j = 0; j < 8; j++) {
					const q = s0 + 16 + j * 16 + i;
					const cur = bilinear(t[q], t[q + 1], fx);
					dst[o + j * w + i] = bilinear(prev, cur, fy);
					prev = cur;
				}
			}
		}
	}
}

// On2 VP6 (Flash variant), optionally with an alpha stream
export class VP6Decoder implements IVideoDecoder {
	public width: number;
	public height: number;
	public hasAlpha: boolean;
	private color: VP6Stream = new VP6Stream();
	private alpha: VP6Stream = null;

	constructor(hasAlpha: boolean = false, width: number = 0, height: number = 0) {
		this.hasAlpha = hasAlpha;
		this.width = width;
		this.height = height;
		if (hasAlpha)
			this.alpha = new VP6Stream();
	}

	public isKeyframe(data: Uint8Array): boolean {
		const i = this.hasAlpha ? 3 : 0;
		return data.length > i && !(data[i] & 0x80);
	}

	public decode(data: Uint8Array): boolean {
		if (data.length <= (this.hasAlpha ? 3 : 0))
			return !!this.color.frame;
		try {
			if (this.hasAlpha) {
				const off = 3 + ((data[0] << 16) | (data[1] << 8) | data[2]);
				if (off <= 3 || off >= data.length)
					return false;
				this.color.decode(data.subarray(3, off));
				this.alpha.decode(data.subarray(off));
			} else {
				this.color.decode(data);
			}
		} catch (e) {
			console.warn('[VP6Decoder]', e);
			return false;
		}
		const f = this.color.frame;
		if (!this.width || this.width > f.stride) this.width = f.stride;
		if (!this.height || this.height > f.rows) this.height = f.rows;
		return true;
	}

	public toRGBA(out: Uint8ClampedArray): void {
		yuvToRGBA(this.color.frame, this.alpha && this.alpha.frame ? this.alpha.frame.y : null,
			this.width, this.height, out);
	}
}
