export const ZIGZAG: number[] = [
	0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5,
	12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
	35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51,
	58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63
];

// Planar YUV 4:2:0 frame, padded to whole macroblocks
export class YUVFrame {
	public stride: number;
	public rows: number;
	public y: Uint8ClampedArray;
	public u: Uint8ClampedArray;
	public v: Uint8ClampedArray;

	constructor(stride: number, rows: number) {
		this.stride = stride;
		this.rows = rows;
		this.y = new Uint8ClampedArray(stride * rows);
		this.u = new Uint8ClampedArray((stride * rows) >> 2);
		this.v = new Uint8ClampedArray((stride * rows) >> 2);
	}
}

export interface IVideoDecoder {
	width: number;
	height: number;
	hasAlpha: boolean;
	isKeyframe(data: Uint8Array): boolean;
	decode(data: Uint8Array): boolean;
	toRGBA(out: Uint8ClampedArray): void;
	// Releases decoder resources (e.g. WASM memory)
	dispose?(): void;
}

// MSB-first bit reader
export class BitReader {
	public data: Uint8Array;
	public pos: number = 0;
	public length: number;

	constructor(data: Uint8Array, start: number = 0) {
		this.data = data;
		this.pos = start * 8;
		this.length = data.length * 8;
	}

	public peek(n: number): number {
		const d = this.data;
		const i = this.pos >> 3;
		const w = ((d[i] << 24) | (d[i + 1] << 16) | (d[i + 2] << 8) | d[i + 3]) << (this.pos & 7);
		return w >>> (32 - n);
	}

	public read(n: number): number {
		if (n === 0)
			return 0;
		if (n > 24)
			return (this.read(n - 16) << 16) | this.read(16);
		const v = this.peek(n);
		this.pos += n;
		return v;
	}

	public bit(): number {
		const v = (this.data[this.pos >> 3] >> (7 - (this.pos & 7))) & 1;
		this.pos++;
		return v;
	}
}

// BT.601 limited range to straight-alpha RGBA (VP6 alpha frames are premultiplied)
export function yuvToRGBA(f: YUVFrame, alpha: Uint8ClampedArray, w: number, h: number, out: Uint8ClampedArray): void {
	const Y = f.y, U = f.u, V = f.v;
	const s = f.stride, cs = s >> 1;
	let o = 0;
	for (let j = 0; j < h; j++) {
		const row = j * s;
		const crow = (j >> 1) * cs;
		for (let i = 0; i < w; i++) {
			const c = crow + (i >> 1);
			const g = (Y[row + i] - 16) * 76309 + 32768;
			const cb = U[c] - 128;
			const cr = V[c] - 128;
			out[o] = (g + cr * 104597) >> 16;
			out[o + 1] = (g - cr * 53279 - cb * 25675) >> 16;
			out[o + 2] = (g + cb * 132201) >> 16;
			if (alpha) {
				const a = alpha[row + i];
				if (a === 0) {
					out[o] = out[o + 1] = out[o + 2] = 0;
				} else if (a < 255) {
					const k = 255 / a;
					out[o] *= k;
					out[o + 1] *= k;
					out[o + 2] *= k;
				}
				out[o + 3] = a;
			} else {
				out[o + 3] = 255;
			}
			o += 4;
		}
	}
}
