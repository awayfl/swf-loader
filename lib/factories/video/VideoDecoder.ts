import { BitmapImage2D } from '@awayjs/stage';
import { Timeline } from '@awayjs/scene';
import { IVideoDecoder } from './VideoFrame';

export enum VideoCodecID {
	H263 = 2,
	Screen = 3,
	VP6 = 4,
	VP6Alpha = 5,
	Screen2 = 6,
	AVC = 7
}

// Optional decoder factories (e.g. lazily loaded WASM codecs); first non-null result wins
export type VideoDecoderFactory = (codec: number, width: number, height: number) => IVideoDecoder;
const videoDecoderFactories: VideoDecoderFactory[] = [];

export function registerVideoDecoderFactory(factory: VideoDecoderFactory): void {
	if (videoDecoderFactories.indexOf(factory) < 0)
		videoDecoderFactories.push(factory);
}

// Preloads the WASM codec for a Flash codec id; returns a promise while it loads, or null
export type VideoCodecPreload = (codec: number) => Promise<void>;
const videoCodecPreloads: VideoCodecPreload[] = [];

export function registerVideoCodecPreload(preload: VideoCodecPreload): void {
	if (videoCodecPreloads.indexOf(preload) < 0)
		videoCodecPreloads.push(preload);
}

// Resolves once every registered preload for this codec has settled; null if nothing is loading
export function preloadVideoCodec(codec: number): Promise<void> {
	const waits: Promise<void>[] = [];
	for (let i = 0; i < videoCodecPreloads.length; i++) {
		try {
			const p = videoCodecPreloads[i](codec);
			if (p)
				waits.push(Promise.resolve(p).then(() => undefined, () => undefined));
		} catch (e) { /* a failed preload must not block the SWF */ }
	}
	return waits.length ? Promise.all(waits).then(() => undefined) : null;
}

// Decoder from a registered factory for a Flash codec id, or null
export function createVideoDecoder(codec: number, width: number = 0, height: number = 0): IVideoDecoder {
	for (let i = 0; i < videoDecoderFactories.length; i++) {
		const dec = videoDecoderFactories[i](codec, width, height);
		if (dec)
			return dec;
	}
	return null;
}

export function createVideoImage(width: number, height: number, alpha: boolean): BitmapImage2D {
	const image = new BitmapImage2D(Math.max(1, width), Math.max(1, height), alpha, null, false);
	image.getDataInternal(true);
	image.invalidateGPU();
	return image;
}

// Frames of an embedded SWF video stream
export class EmbeddedVideoStream {
	public width: number;
	public height: number;
	public codec: number;
	public deblocking: number;
	public smoothing: boolean;
	public frames: Uint8Array[] = [];

	constructor(width: number, height: number, codec: number, deblocking: number, smoothing: boolean) {
		this.width = width;
		this.height = height;
		this.codec = codec;
		this.deblocking = deblocking;
		this.smoothing = smoothing;
	}
}

// Per-instance playback of an embedded stream
export class EmbeddedVideoPlayer {
	public stream: EmbeddedVideoStream;
	public image: BitmapImage2D;
	private decoder: IVideoDecoder;
	private current: number = -1;
	// Last frame requested, and whether its packets were already passed to the decoder
	private requested: number = -1;
	private fed: boolean = false;
	private timer: any = 0;
	private retries: number = 0;
	// Called when a retry renders a frame that showFrame could not return yet
	public onFrame: () => void = null;

	constructor(stream: EmbeddedVideoStream, image: BitmapImage2D = null) {
		this.stream = stream;
		this.decoder = createVideoDecoder(stream.codec, stream.width, stream.height);
		this.image = image || createVideoImage(stream.width, stream.height, stream.codec === VideoCodecID.VP6Alpha);
		activeVideoStreams.push(this);
	}

	public showFrame(index: number): boolean {
		const frames = this.stream.frames;
		if (!frames.length)
			return false;
		index = Math.min(index, frames.length - 1);
		if (index === this.current)
			return false;
		this.requested = index;
		this.fed = false;
		this.retries = 0;
		return this.render();
	}

	private render(): boolean {
		const frames = this.stream.frames;
		const index = this.requested;
		// The decoder factory may be registered after this player was created
		if (!this.decoder)
			this.decoder = createVideoDecoder(this.stream.codec, this.stream.width, this.stream.height);
		const dec = this.decoder;
		if (!dec)
			return false;
		let ok = false;
		if (!this.fed) {
			let start = this.current + 1;
			// Restart from the nearest keyframe when seeking
			let key = index;
			while (key > 0 && !(frames[key] && dec.isKeyframe(frames[key])))
				key--;
			if (this.current < 0 || index < this.current || key > start)
				start = key;
			for (let i = start; i <= index; i++)
				if (frames[i] && frames[i].length && dec.decode(frames[i]))
					ok = true;
			this.fed = true;
		}
		// A lazily loaded decoder reports ready once it has replayed the queued packets
		if (!ok && (<any> dec).ready)
			ok = true;
		if (!ok) {
			if ((<any> dec).ready === false)
				this.retry();
			return false;
		}
		this.current = index;
		const out = this.image.getDataInternal(true);
		if (dec.width === this.image.width && dec.height === this.image.height) {
			dec.toRGBA(out);
		} else {
			const buf = new Uint8ClampedArray(dec.width * dec.height * 4);
			dec.toRGBA(buf);
			const w = Math.min(dec.width, this.image.width) * 4;
			for (let y = 0; y < Math.min(dec.height, this.image.height); y++)
				out.set(buf.subarray(y * dec.width * 4, y * dec.width * 4 + w), y * this.image.width * 4);
		}
		this.image.invalidateGPU();
		return true;
	}

	// Try again shortly while the decoder is still loading
	private retry(): void {
		// Give up after about 10 seconds if the decoder never becomes ready
		if (this.timer || ++this.retries > 600)
			return;
		this.timer = setTimeout(() => {
			this.timer = 0;
			if (this.requested !== this.current && this.render()) {
				this.image.invalidateGPU();
				if (this.onFrame)
					this.onFrame();
			}
		}, 16);
	}

	public close(): void {
		if (this.timer)
			clearTimeout(this.timer);
		this.timer = 0;
		this.requested = -1;
		this.onFrame = null;
		if (this.decoder && this.decoder.dispose)
			this.decoder.dispose();
		this.decoder = null;
		const i = activeVideoStreams.indexOf(this);
		if (i >= 0) activeVideoStreams.splice(i, 1);
	}
}

// Timeline action that selects an embedded video frame
export const SET_VIDEO_FRAME = 300;

(<any> Timeline.applyFunctionMap)[SET_VIDEO_FRAME] = (timeline: Timeline, child: any, mc: any, i: number) => {
	const player: EmbeddedVideoPlayer = child.videoPlayer || (child.image && child.image.videoPlayer);
	if (player)
		player.showFrame(timeline.properties_stream_int[i]);
};

// Streams to stop when the stage is disposed
export const activeVideoStreams: { close(): void }[] = [];

export function closeActiveVideoStreams(): void {
	while (activeVideoStreams.length)
		activeVideoStreams.pop().close();
}
