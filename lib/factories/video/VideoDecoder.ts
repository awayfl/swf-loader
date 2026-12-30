import { BitmapImage2D } from '@awayjs/stage';
import { Timeline } from '@awayjs/scene';
import { IVideoDecoder } from './VideoFrame';
import { H263Decoder } from './H263Decoder';
import { VP6Decoder } from './VP6Decoder';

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

// Software decoder for a Flash codec id, or null if unsupported
export function createVideoDecoder(codec: number, width: number = 0, height: number = 0): IVideoDecoder {
	for (let i = 0; i < videoDecoderFactories.length; i++) {
		const dec = videoDecoderFactories[i](codec, width, height);
		if (dec)
			return dec;
	}
	switch (codec) {
		case VideoCodecID.H263:
			return new H263Decoder();
		case VideoCodecID.VP6:
			return new VP6Decoder(false, width, height);
		case VideoCodecID.VP6Alpha:
			return new VP6Decoder(true, width, height);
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

	constructor(stream: EmbeddedVideoStream, image: BitmapImage2D = null) {
		this.stream = stream;
		this.decoder = createVideoDecoder(stream.codec, stream.width, stream.height);
		this.image = image || createVideoImage(stream.width, stream.height, stream.codec === VideoCodecID.VP6Alpha);
		activeVideoStreams.push(this);
	}

	public showFrame(index: number): boolean {
		const dec = this.decoder, frames = this.stream.frames;
		if (!dec || index === this.current || !frames.length)
			return false;
		index = Math.min(index, frames.length - 1);
		let start = this.current + 1;
		// Restart from the nearest keyframe when seeking
		let key = index;
		while (key > 0 && !(frames[key] && dec.isKeyframe(frames[key])))
			key--;
		if (this.current < 0 || index < this.current || key > start)
			start = key;
		let ok = false;
		for (let i = start; i <= index; i++)
			if (frames[i] && frames[i].length && dec.decode(frames[i]))
				ok = true;
		this.current = index;
		if (!ok)
			return false;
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

	public close(): void {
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
