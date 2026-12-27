import {
	AssetEvent,
	LoaderEvent,
	AssetLibrary,
	URLRequest,
	URLLoaderEvent,
	RequestAnimationFrame,
	AudioManager,
	PerspectiveProjection,
	CoordinateSystem,
	ColorUtils,
	Loader,
	WaveAudioParser,
	EventDispatcher,
	Vector3D,
	Point,
} from '@awayjs/core';
import {
	DisplayObjectContainer,
	MovieClip,
	FrameScriptManager,
	MouseManager,
	DefaultFontManager,
	ISceneGraphFactory,
} from '@awayjs/scene';

import { Stage, BitmapImage2D, Image2DParser, TouchPoint, StageQuality, ContextGLProfile, ContextMode, StageManager } from '@awayjs/stage';
import { ContainerNode, IContainer, Partition, PartitionNode, PickGroup, PickPool, RaycastPicker, View } from '@awayjs/view';
import { DefaultRenderer, RenderGroup } from '@awayjs/renderer';

import { MovieClipSoundsManager } from './factories/timelinesounds/MovieClipSoundsManager';
import { StageScaleMode } from './factories/as3webFlash/display/StageScaleMode';
import { StageAlign } from './factories/as3webFlash/display/StageAlign';
import { AVMVERSION } from './factories/base/AVMVersion';
import { AVMTestHandler } from './AVMTestHandler';
import { SWFParser } from './parsers/SWFParser';
import { IAVMHandler } from './IAVMHandler';
import { SWFFile } from './parsers/SWFFile';
import { IAVMStage } from './IAVMStage';
import { AVMEvent } from './AVMEvent';
import { globalRedirectRules } from './redirectResolver';

export const enum StageDisplayState {
	FULL_SCREEN = 'fullScreen',
	FULL_SCREEN_INTERACTIVE = 'fullScreenInteractive',
	NORMAL = 'normal',
}

function parseRelative(value: string | number, from: number): number {
	// not require replace %, parsefloat MUST (by spec) ignore it
	if (typeof value === 'string' && value.includes('%')) {
		return from * parseFloat(value) / 100;
	}
	return +value;
}
export interface IStage3DCanvasEntry {
	context3D?: any;
	index?: number;
	x: number;
	y: number;
	width: number;
	height: number;
	visible: boolean;
}

export class AVMStage extends EventDispatcher implements IAVMStage {

	private _root: DisplayObjectContainer;
	private _rootNode: ContainerNode;
	private _partitionNode: PartitionNode;
	private _partition: Partition;
	private _renderer: DefaultRenderer;
	private _view: View;
	private _pickPool: PickPool;
	private _mousePicker: RaycastPicker;
	private _mouseManager: MouseManager;
	private _swfFile: SWFFile;
	private _avmHandlers: StringMap<IAVMHandler>;
	public avmTestHandler: AVMTestHandler;
	protected _avmHandler: IAVMHandler;
	private _timer: RequestAnimationFrame;
	private _time: number;

	private _align: StageAlign;
	private _scaleMode: StageScaleMode;
	private _alignAllowUpdate: boolean;
	private _scaleModeAllowUpdate: boolean;

	private _baseStageWidth: number;
	private _baseStageHeight: number;
	private _stageWidth: number;
	private _stageHeight: number;

	private _frameRate: number;
	private _showFrameRate: boolean;
	private _showFrameRateIntervalID: number;

	private _fpsTextField: HTMLDivElement;
	private _currentFps: number;
	private _projection: PerspectiveProjection;
	private _stage3Ds: Stage[];
	private _rendererStage: Stage;
	private _displayState: StageDisplayState;

	private _trapResize = false;
	private _stage3DEntries: IStage3DCanvasEntry[] = [];
	private _s3dProg: WebGLProgram = null;
	private _s3dBuf: WebGLBuffer = null;
	private _s3dLocs: any = null;
	private _savedColorMask: boolean[] = null;
	private _savedScissor: boolean = false;
	private _stage3DHooked: boolean = false;

	private _x: any;
	private _y: any;
	private _w: any;
	private _h: any;

	private _bgRed: number = 0;
	private _bgGreen: number = 0;
	private _bgBlue: number = 0;

	private _volume: number = 1;
	private _isPaused: boolean;

	protected _gameConfig: IGameConfig = null;
	private _curFile: IResourceFile = null;

	public static runtimeStartTime: number = 0;

	protected static _instance: AVMStage = null;
	public static instance(): AVMStage {
		if (!AVMStage._instance)
			throw ('AVMStage._instance should exists but does not');
		return AVMStage._instance;
	}

	public static forceINT: boolean = false;

	public get factory(): ISceneGraphFactory {
		return this._avmHandler.factory;
	}

	private _requestedRender: boolean = false;

	constructor(gameConfig: IGameConfig) {

		super();

		//if (AVMStage._instance)
		//	throw ('Only one AVMStage is allowed to be constructed');

		AVMStage._instance = this;

		Loader.enableParsers([WaveAudioParser, SWFParser, Image2DParser]);

		this._time = 0;
		this._currentFps = 0;

		this._avmHandlers = {};

		this._baseStageWidth = this._stageWidth = 550;
		this._baseStageHeight = this._stageHeight = 400;

		this._scaleMode = StageScaleMode.SHOW_ALL;
		this._align = StageAlign.TOP_LEFT;
		this._scaleModeAllowUpdate = true;
		this._alignAllowUpdate = true;
		if (gameConfig.stageScaleMode) {
			this._scaleMode = gameConfig.stageScaleMode;
			this._scaleModeAllowUpdate = false;
		}
		if (gameConfig.stageAlign) {
			this._align = gameConfig.stageAlign;
			this._alignAllowUpdate = false;
		}
		if (gameConfig.forceINT) {
			AVMStage.forceINT = gameConfig.forceINT;
		}

		this._frameRate = 30;
		this._showFrameRateIntervalID = -1;

		this._x = gameConfig.x ? gameConfig.x : 0;
		this._y = gameConfig.y ? gameConfig.y : 0;
		this._w = gameConfig.w ? gameConfig.w : '100%';
		this._h = gameConfig.h ? gameConfig.h : '100%';

		this._isPaused = false;

		this._gameConfig = gameConfig;

		// init awayengine
		this.initAwayEngine();
		this._renderer.view.backgroundAlpha = 0;
		AudioManager.setVolume(1);

		// resize event listens on window
		this._resizeCallbackDelegate = (event: any) => this.resizeCallback(event);
		window.addEventListener('resize', this._resizeCallbackDelegate);

		this._onLoaderStartDelegate = (event: LoaderEvent) => this.onLoaderStart(event);
		this._onLoaderCompleteDelegate = (event: LoaderEvent) => this.onLoaderComplete(event);
		this._onAssetCompleteDelegate = (event: AssetEvent) => this._onAssetComplete(event);
		this._onLoadErrorDelegate = (event: URLLoaderEvent) => this._onLoadError(event);

		if (this._gameConfig.testConfig) {
			this.avmTestHandler = new AVMTestHandler(this._gameConfig.testConfig, this);
		}

		this.showFrameRate = this._gameConfig.showFPS;

		document.addEventListener('fullscreenchange', this.onFullscreenChanged.bind(this));
	}

	public dispose() {
		console.log('dispose');
		this._timer.stop();
		this._timer = null;
		this._avmHandler.dispose();
	}

	public get root(): DisplayObjectContainer {
		return this._root;
	}

	public get partitionNode(): PartitionNode {
		return this._partitionNode;
	}

	public getNode(container: IContainer): ContainerNode {
		return this._partitionNode.getNode(container);
	}

	public get view(): View {
		return this._view;
	}

	public get pickPool(): PickPool {
		return this._pickPool;
	}

	public get mousePicker(): RaycastPicker {
		return this._mousePicker;
	}

	public get mouseManager(): MouseManager {
		return this._mouseManager;
	}

	public get config(): IGameConfig {
		return this._gameConfig;
	}

	public registerAVMStageHandler(value: IAVMHandler) {
		this._avmHandlers[value.avmVersion] = value;
	}

	public set displayState(v: StageDisplayState) {
		if (!document.fullscreenEnabled) {
			this._displayState = StageDisplayState.NORMAL;
			return;
		}

		switch (v) {
			case StageDisplayState.FULL_SCREEN_INTERACTIVE:
			case StageDisplayState.FULL_SCREEN:
				if (Element.prototype.requestFullscreen) {
					document.body.requestFullscreen().then(() => {
						this._displayState = v;
					});
				}
				break;
			default:
				this._displayState = v;
				if (document.fullscreenElement) {
					document.exitFullscreen();
				}
		}
	}

	public get displayState() {
		return this._displayState;
	}

	private onFullscreenChanged(_e) {
		if (!document.fullscreenElement) {
			this._displayState = StageDisplayState.NORMAL;
		}
	}

	private initAwayEngine() {

		//create the projection
		this._projection = new PerspectiveProjection();
		this._projection.coordinateSystem = CoordinateSystem.RIGHT_HANDED;
		this._projection.originX = -1;
		this._projection.originY = 1;
		this._projection.transform.moveTo(0, 0, -1000);
		this._projection.scale = 1000 / window.innerHeight;

		//create the partition
		this._view = new View(this._projection, null, false, ContextGLProfile.BASELINE, ContextMode.AUTO, true);
		this._root = new DisplayObjectContainer();
		this._partition = new Partition(this._root);
		this._partitionNode = this._partition.getNode(this._root);
		this._rootNode = this._partition.globalNode;

		//create the pickers
		this._pickPool = PickGroup.getPool(this._view);
		this._mousePicker = this._pickPool.getRaycastPicker(this._rootNode);
		this._mousePicker.shapeFlag = true;
		this._mouseManager = MouseManager.getInstance(this._view.stage);

		//create the renderer
		this._renderer = RenderGroup.getInstance(DefaultRenderer).getRenderer<DefaultRenderer>(this._view, this._rootNode);
		this._rendererStage = this._view.stage;
		this._hookStage3DComposite();
		this._rendererStage.container.style.visibility = 'hidden';
		this._rendererStage.container.style.zIndex = '7';
		this._rendererStage.antiAlias = 0;
		this._renderer.renderableSorter = null;//new RenderableSort2D();

		//create the stage3ds
		let stageManager = StageManager.getInstance();
		this._stage3Ds = Array<Stage>(stageManager.numSlotsFree);
		for (let i: number = 0; i < this._stage3Ds.length; i++) {
			this._stage3Ds[i] = 
				stageManager.getFreeStage(false, ContextGLProfile.BASELINE, 
					ContextMode.AUTO, !(i == 0));
			this.stage3Ds[i].visible = false;
		}

	}

	public registerStage3D(entry: IStage3DCanvasEntry): void {
		if (this._stage3DEntries.indexOf(entry) === -1) {
			this._stage3DEntries.push(entry);
		}
	}

	public unregisterStage3D(entry: IStage3DCanvasEntry): void {
		const idx = this._stage3DEntries.indexOf(entry);
		if (idx !== -1) {
			this._stage3DEntries.splice(idx, 1);
		}
	}

	public getAwayStageForStage3D(): Stage {
		return this._rendererStage;
	}

	private _hookStage3DComposite(): void {
		if (this._stage3DHooked) return;
		this._stage3DHooked = true;
		const view: any = this._view;
		const origClear = view.clear.bind(view);
		view.clear = (...args: any[]) => {
			if (this._stage3DEntries.length) this._resetAwayGLStateBefore();
			origClear(...args);
			if (this._stage3DEntries.length) {
				this._resetAwayGLStateBefore();
				const gl: any = (this._rendererStage as any).context._gl;
				this._savedColorMask = Array.from(gl.getParameter(gl.COLOR_WRITEMASK));
				this._savedScissor = gl.isEnabled(gl.SCISSOR_TEST);
				this._compositeStage3D();
				this._resetAwayGLStateAfter();
			}
		};
	}

	private _resetAwayGLStateBefore(): void {
		const stage: any = this._rendererStage;
		const ctx: any = stage.context;
		const gl: any = ctx._gl;
		const tc = ctx._texContext;
		const rt = tc._currentRT;
		gl.bindFramebuffer(gl.FRAMEBUFFER, rt ? rt._framebuffer : null);
		const v: any = this._view;
		gl.clearColor(v._backgroundRed, v._backgroundGreen, v._backgroundBlue, v.backgroundAlpha);
		gl.clearDepth(1);
		gl.clearStencil(0);
	}

	private _resetAwayGLStateAfter(): void {
		const savedColorMask: boolean[] = this._savedColorMask;
		const savedScissor: boolean = this._savedScissor;
		const stage: any = this._rendererStage;
		const ctx: any = stage.context;
		const gl: any = ctx._gl;
		const tc = ctx._texContext;
		const rt = tc._currentRT;
		gl.bindFramebuffer(gl.FRAMEBUFFER, rt ? rt._framebuffer : null);
		if (ctx._vaoContext) ctx._vaoContext.unbindVertexArrays();
		gl.useProgram(null);
		ctx._currentProgram = null;
		for (let i = 0; i < 8; i++) {
			gl.disableVertexAttribArray(i);
			gl.activeTexture(gl.TEXTURE0 + i);
			gl.bindTexture(gl.TEXTURE_2D, null);
			gl.bindTexture(gl.TEXTURE_CUBE_MAP, null);
		}
		gl.activeTexture(gl.TEXTURE0);
		tc._lastBoundedTexture = null;
		gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
		ctx._lastBoundedIndexBuffer = null;
		ctx._currentArrayBuffer = null;
		gl.disable(gl.STENCIL_TEST);
		gl.disable(gl.CULL_FACE);
		gl.frontFace(gl.CCW);
		if (savedColorMask) gl.colorMask(savedColorMask[0], savedColorMask[1], savedColorMask[2], savedColorMask[3]);
		if (savedScissor) gl.enable(gl.SCISSOR_TEST); else gl.disable(gl.SCISSOR_TEST);
		gl.depthMask(true);
		gl.stencilMask(0xff);
		const bs: any = ctx._blendState;
		if (bs && bs.fixedValues) {
			bs.fixedValues[0] = -1;
			bs.dirty = true;
		}
		const bv: number[] = bs ? bs.values : null;
		if (bv && !bv[0]) {
			gl.disable(gl.BLEND);
		} else {
			gl.enable(gl.BLEND);
			if (bv) {
				if (bv[1] !== bv[2]) gl.blendEquationSeparate(bv[1], bv[2]); else gl.blendEquation(bv[1]);
				if (bv[5] !== -1) gl.blendFuncSeparate(bv[3], bv[4], bv[5], bv[6]); else gl.blendFunc(bv[3], bv[4]);
			} else {
				gl.blendEquation(gl.FUNC_ADD);
				gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
			}
		}
		const states = [
			'_clearColorState', '_viewportState', '_blendState',
			'_colorMapState', '_depthState', '_stencilState', '_cullState',
		];
		for (const k of states) {
			if (ctx[k]) ctx[k].dirty = true;
		}
		stage._lastScissorBox = null;
		const vp = stage._activeTargetConf && stage._activeTargetConf.target;
		if (!vp) {
			gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
		}
	}

	private _initStage3DProgram(gl: any): void {
		if (this._s3dProg) return;
		const vs = 'attribute vec2 aPos;attribute vec2 aUV;varying vec2 vUV;'
			+ 'void main(){vUV=aUV;gl_Position=vec4(aPos,0.0,1.0);}';
		const fs = 'precision mediump float;varying vec2 vUV;uniform sampler2D uTex;'
			+ 'void main(){vec4 c=texture2D(uTex,vUV);gl_FragColor=vec4(c.rgb,1.0);}';
		const compile = (type: number, src: string) => {
			const sh = gl.createShader(type);
			gl.shaderSource(sh, src);
			gl.compileShader(sh);
			return sh;
		};
		const prog = gl.createProgram();
		gl.attachShader(prog, compile(gl.VERTEX_SHADER, vs));
		gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, fs));
		gl.bindAttribLocation(prog, 0, 'aPos');
		gl.bindAttribLocation(prog, 1, 'aUV');
		gl.linkProgram(prog);
		this._s3dProg = prog;
		this._s3dLocs = {
			pos: gl.getAttribLocation(prog, 'aPos'),
			uv: gl.getAttribLocation(prog, 'aUV'),
			tex: gl.getUniformLocation(prog, 'uTex'),
		};
		this._s3dBuf = gl.createBuffer();
	}

	private _compositeStage3D(): void {
		const stage: any = this._rendererStage;
		const gl: any = stage.context._gl;
		const entries = this._stage3DEntries
			.filter(e => e.visible && e.width > 0 && e.height > 0
				&& e.context3D && e.context3D._bbPresented && e.context3D._bbTex)
			.sort((p, q) => (p.index || 0) - (q.index || 0));
		if (!entries.length) return;

		this._initStage3DProgram(gl);
		const isTarget = !!this._view.target;
		const vp = gl.getParameter(gl.VIEWPORT);
		const tgt: any = this._view.target;
		const vpW = tgt ? tgt.width : gl.drawingBufferWidth;
		const vpH = tgt ? tgt.height : gl.drawingBufferHeight;
		gl.viewport(0, 0, vpW, vpH);
		const stageW = this._stageWidth;
		const stageH = this._stageHeight;

		const ctx: any = stage.context;
		if (ctx._vaoContext) ctx._vaoContext.unbindVertexArrays();
		gl.useProgram(this._s3dProg);
		gl.disable(gl.DEPTH_TEST);
		gl.disable(gl.STENCIL_TEST);
		gl.disable(gl.CULL_FACE);
		gl.disable(gl.SCISSOR_TEST);
		gl.disable(gl.BLEND);
		gl.colorMask(true, true, true, true);
		gl.activeTexture(gl.TEXTURE0);
		gl.uniform1i(this._s3dLocs.tex, 0);
		gl.bindBuffer(gl.ARRAY_BUFFER, this._s3dBuf);
		gl.enableVertexAttribArray(this._s3dLocs.pos);
		gl.enableVertexAttribArray(this._s3dLocs.uv);

		for (const e of entries) {
			const x0 = (e.x / stageW) * 2 - 1;
			const x1 = ((e.x + e.width) / stageW) * 2 - 1;
			let yTop = 1 - (e.y / stageH) * 2;
			let yBot = 1 - ((e.y + e.height) / stageH) * 2;
			if (isTarget) {
				yTop = -yTop;
				yBot = -yBot;
			}
			const data = new Float32Array([
				x0, yBot, 0, 0,
				x1, yBot, 1, 0,
				x0, yTop, 0, 1,
				x0, yTop, 0, 1,
				x1, yBot, 1, 0,
				x1, yTop, 1, 1,
			]);
			gl.bufferData(gl.ARRAY_BUFFER, data, gl.STREAM_DRAW);
			gl.vertexAttribPointer(this._s3dLocs.pos, 2, gl.FLOAT, false, 16, 0);
			gl.vertexAttribPointer(this._s3dLocs.uv, 2, gl.FLOAT, false, 16, 8);
			gl.bindTexture(gl.TEXTURE_2D, e.context3D._bbTex);
			gl.drawArrays(gl.TRIANGLES, 0, 6);
		}
		gl.viewport(vp[0], vp[1], vpW, vpH);
	}

	public playSWF(buffer: any, url: string) {

		this._gameConfig = {
			files: [{ data: buffer, path: url, resourceType: ResourceType.GAME }],
		};
		this.addEventListener(LoaderEvent.LOADER_COMPLETE, (_e) => this.play());
		this.loadNextResource();
	}

	public snapshot(callback: Function) {

		const myBitmap: BitmapImage2D = new BitmapImage2D(this._stageWidth, this._stageHeight, true, 0xffffffff, false);

		// flip vertically before rendering, as SceneImage2D.draw() does
		const transform = this._projection.transform;
		const saved = transform.matrix3D.clone();
		const m = transform.matrix3D;
		m.appendScale(1, -1, 1);
		m.appendTranslation(0, this._stageHeight, 0);
		transform.matrix3D = m;

		this._renderer.queueSnapshot(myBitmap);
		this._renderer.view.target = myBitmap;
		this._renderer.render();
		this._renderer.view.target = null;
		transform.matrix3D = saved;
		myBitmap.invalidate();

		const htmlCanvas: HTMLCanvasElement = document.createElement('canvas');
		htmlCanvas.width = this._stageWidth;
		htmlCanvas.height = this._stageHeight;

		const context: CanvasRenderingContext2D = htmlCanvas.getContext('2d');
		const imageData: ImageData = context.getImageData(0, 0, this._stageWidth, this._stageHeight);
		imageData.data.set(myBitmap.data.subarray(0, this._stageWidth * this._stageHeight * 4));
		context.putImageData(imageData, 0, 0);

		if (callback)
			callback(htmlCanvas);
	}

	public loadNextResource(event: LoaderEvent = null) {
		this._curFile = this._gameConfig.files.shift();
		if (this._curFile) {
			const parser = new SWFParser();
			parser.fileName = this._curFile.path;
			if (this._curFile.resourceType != ResourceType.GAME) {
				DefaultFontManager.deviceFontsLoading = true;
			} else {
				DefaultFontManager.deviceFontsLoading = false;
				if (this._swfFile) {
					throw 'Only playing of 1 SWF file is supported at the moment';
				}
				parser.onFactoryRequest = (swfFile) => {
					this._swfFile = swfFile;
					this.frameRate = this._swfFile.frameRate;

					// todo: these values should already been modded in the parser:
					this.color = ColorUtils.f32_RGBA_To_f32_ARGB(swfFile.backgroundColor);

					this._stageWidth = this._swfFile.bounds.width / 20;
					this._stageHeight = this._swfFile.bounds.height / 20;
					this._baseStageHeight = this._stageHeight;
					this._baseStageWidth = this._stageWidth;
					this.resizeCallback();

					const avmName: AVMVERSION = this._swfFile.useAVM1 ? AVMVERSION.AVM1 : AVMVERSION.AVM2;

					this._avmHandler = this._avmHandlers[avmName];

					if (this.avmTestHandler && !this.avmTestHandler.config.settings.onlyTraces) {
						/*if(this._swfFile.useAVM1){
							// in FP when using the shell.swf, avm1 traces are 1 frame behind
							// so we mimmic that behavior here
							this.avmTestHandler.nextFrame();
						}*/
						this.avmTestHandler.setSWF(this._swfFile);
					}

					if (!this._avmHandler) {
						throw 'no avm-handler installed for ' + avmName;
					}
					this._avmHandler.init(this, this._swfFile, (hasInit) => {
						parser.factory = this._avmHandler.factory;
						SWFParser.factory = this._avmHandler.factory;
						if (hasInit)
							this.dispatchEvent(new AVMEvent(AVMEvent.AVM_COMPLETE, avmName));
					});
				};
			}
			// Parser will not be provided with factory. DefaultSceneGraphFactory will be used
			AssetLibrary.addEventListener(LoaderEvent.LOADER_START, this._onLoaderStartDelegate);
			AssetLibrary.addEventListener(AssetEvent.ASSET_COMPLETE, this._onAssetCompleteDelegate);
			AssetLibrary.addEventListener(LoaderEvent.LOADER_COMPLETE, this._onLoaderCompleteDelegate);
			AssetLibrary.addEventListener(URLLoaderEvent.LOAD_ERROR, this._onLoadErrorDelegate);
			if (this._curFile.data) {
				AssetLibrary.loadData(this._curFile.data, null, this._curFile.path, parser);
			} else {
				AssetLibrary.load(new URLRequest(this._curFile.path), null, this._curFile.path, parser);
			}
		} else {
			if (!this._swfFile) {
				throw 'no valid SWFFile was loaded!';
			}
			if (event) {
				this.dispatchEvent(event);
			}
		}
	}

	public load() {
		if (!this._gameConfig.files || !this._gameConfig.files.length) {
			throw ('AVMStage: gameConfig.files must have positive length');
		}

		globalRedirectRules.push.apply(globalRedirectRules, this._gameConfig.redirects);

		this.loadNextResource(new LoaderEvent(LoaderEvent.LOADER_COMPLETE));
	}

	private _onLoaderStartDelegate: (event: LoaderEvent) => void;
	public onLoaderStart(event: LoaderEvent) {
		this.dispatchEvent(event);
	}

	private _onAssetCompleteDelegate: (event: AssetEvent) => void;
	public _onAssetComplete(event: AssetEvent) {
		// atm we only addAssets to avmHandler that come from the game swf
		// preloaded files are fonts, and are handled by DefaultManager outside of SWF
		if (this._curFile.resourceType == ResourceType.GAME) {
			if (AVMStage.runtimeStartTime == 0) {
				AVMStage.runtimeStartTime = Date.now();
			}
			this._avmHandler.addAsset(event.asset, true);
		}
		this.dispatchEvent(event);
	}

	private _onLoaderCompleteDelegate: (event: LoaderEvent) => void;
	public onLoaderComplete(event: LoaderEvent) {
		if (this._root)
			this._root.dispatchEvent(event);
		AssetLibrary.removeEventListener(AssetEvent.ASSET_COMPLETE, this._onAssetCompleteDelegate);
		AssetLibrary.removeEventListener(LoaderEvent.LOADER_COMPLETE, this._onLoaderCompleteDelegate);
		AssetLibrary.removeEventListener(URLLoaderEvent.LOAD_ERROR, this._onLoadErrorDelegate);
		this.loadNextResource(event);
	}

	private _onLoadErrorDelegate: (event: URLLoaderEvent) => void;
	public _onLoadError(event: URLLoaderEvent) {
		AssetLibrary.removeEventListener(AssetEvent.ASSET_COMPLETE, this._onAssetCompleteDelegate);
		AssetLibrary.removeEventListener(LoaderEvent.LOADER_COMPLETE, this._onLoaderCompleteDelegate);
		AssetLibrary.removeEventListener(URLLoaderEvent.LOAD_ERROR, this._onLoadErrorDelegate);
		console.log('error loading swf');
		this.dispatchEvent(event);
	}

	public play(offset: number = 0): void {
		// start the main_loop:
		this.resizeCallback(null);
		this._timer = new RequestAnimationFrame(this.main_loop, this);
		this._timer.start();

		const rootMC: MovieClip = <MovieClip> this._root.getChildAt(0);
		if (!rootMC) {
			console.warn('warning: AVMPlayer.play called, but no scene is loaded');
			return;
		}
		if (offset) {
			rootMC.currentFrameIndex = offset;
		}

		// manually move playhead to next frame, so we immediatly render something
		this.showNextFrame(0);
		this._rendererStage.visible = true;
		for(let i = 0; i < this.stage3Ds.length; i++) 
			this.stage3Ds[i].visible = true;
	}

	public updateFPS(): void {
		this._fpsTextField.style.visibility = (!this._currentFps || !this._frameRate) ? 'hidden' : 'visible';
		this._fpsTextField.innerText = this._currentFps.toFixed(2) + '/' + this._frameRate + ' fps';
		this._currentFps = 0;
	}

	public setStageDimensions(x: any, y: any, w: any, h: any) {
		this._x = x;
		this._y = y;
		this._w = w;
		this._h = h;
		this.resizeStageInternal();
	}

	private resizeStageInternal(noEmitResize = false) {
		const x = parseRelative(this._x, window.innerWidth);
		const y = parseRelative(this._y, window.innerHeight);
		const w = parseRelative(this._w, window.innerWidth);
		const h = parseRelative(this._h, window.innerHeight);

		// we should supress pixel ratio scaling for stage when there are scale limit
		const supressPixelRatio = !!this._gameConfig.maxStageScale;
		const maxScale = (+this._gameConfig.maxStageScale || 10);
		const maxWidth = maxScale * this._baseStageWidth;
		const maxHeight = maxScale * this._baseStageHeight;
		const aspect = this._baseStageWidth / this._baseStageHeight;
		const container = this._rendererStage.container;
		const dpi = supressPixelRatio ? self.devicePixelRatio : 1;

		let newX = x;
		let newY = y;
		let scaledWidth = w;
		let scaledHeight = h;

		// this is CSS bassed width/heigth, used for apply canvas style
		// real canvas size can be greater or less render dimension
		let targetWidth = w;
		let targetHeight = h;

		// todo: correctly implement all StageScaleModes;
		switch (this._scaleMode) {
			case StageScaleMode.NO_SCALE: {
				this._projection.scale = 1000 / h;
				this._stageWidth = w;
				this._stageHeight = h;
				break;
			}
			case StageScaleMode.SHOW_ALL: {
				targetHeight = h;
				targetWidth = aspect * h;

				scaledHeight = Math.min(maxHeight, targetHeight * dpi);
				scaledWidth = aspect * scaledHeight;

				if (targetWidth > w || scaledWidth > maxWidth) {
					targetWidth = w ;
					targetHeight = w / aspect;

					scaledWidth = Math.min(maxWidth, targetWidth * dpi);
					scaledHeight = scaledWidth / aspect;
				}

				newX += (w - targetWidth) / 2;
				newY += (h - targetHeight) / 2;

				if (supressPixelRatio) {
					// limit pixel ratio to 1 and supress auto scale
					// now stage will ignore pixel ratio and will equal `scaledWidth`
					this._rendererStage.pixelRatio = 1;
					if(AVMStage.instance().scaleMode != StageScaleMode.NO_SCALE)
						for(let i = 0; i < this.stage3Ds.length; i++) {
							this.stage3Ds[i].pixelRatio = this._rendererStage.pixelRatio;
					}
				}

				this._projection.scale = 1000 / this._stageHeight;
				break;
			}
			case StageScaleMode.EXACT_FIT:
			case StageScaleMode.NO_BORDER:

				targetHeight = w / aspect;
				targetWidth = w;

				scaledWidth = Math.min(maxWidth, targetWidth * dpi);
				scaledHeight = scaledWidth / aspect;

				if (targetHeight < h || scaledHeight > maxHeight) {
					targetWidth = h * aspect;
					targetHeight = h;

					scaledHeight = Math.min(maxHeight, targetHeight * dpi);
					scaledWidth = scaledHeight * aspect;
				}

				newX += (w - targetWidth) / 2;
				newY += (h - targetHeight) / 2;

				if (supressPixelRatio) {
					// limit pixel ratio to 1 and supress auto scale
					// now stage will ignore pixel ratio and will equal `scaledWidth`
					this._rendererStage.pixelRatio = 1;
					if(AVMStage.instance().scaleMode != StageScaleMode.NO_SCALE)
						for(let i = 0; i < this.stage3Ds.length; i++) {
							this.stage3Ds[i].pixelRatio = this._rendererStage.pixelRatio;
					}
				}

				this._projection.scale = 1000 / this._stageHeight;
				break;
			default:
				console.log('Stage: only implemented StageScaleMode are NO_SCALE, SHOW_ALL');
				break;
		}

		// todo: correctly implement all alignModes;
		switch (this._align) {
			default:
				console.log('Stage: only implemented StageAlign is TOP_LEFT');
			case StageAlign.TOP_LEFT:
				this._view.x = newX;
				this._view.y = newY;
				for(let i = 0; i < this.stage3Ds.length; i++) {
					this.stage3Ds[i].x = newX;
					this.stage3Ds[i].y = newY;
				}
				break;
		}

		this._view.width = scaledWidth;
		this._view.height = scaledHeight;
		if(AVMStage.instance().scaleMode != StageScaleMode.NO_SCALE)
			for(let i = 0; i < this.stage3Ds.length; i++) {
				this.stage3Ds[i].width = scaledWidth;
				this.stage3Ds[i].height = scaledHeight;
			}
		this.stage3Ds[0].clear(this._bgRed, this._bgGreen, this._bgBlue);

		// override canvas dimension, we can scale down it
		// this is REQUIRED because stage set dimension relative scale
		container.style.width = targetWidth + 'px';
		container.style.height = targetHeight + 'px';

		if (this._fpsTextField)
			this._fpsTextField.style.left = (window.innerWidth * 0.5 - 50 + 'px');

		// we should not a emit resize event onto stage when property changed inside AVM
		if (this._avmHandler && !noEmitResize) {
			// we should emit resize in loop instead of immediate, prevent stack overflow
			this._trapResize = true;
		}
	}

	private _resizeCallbackDelegate: (event: any) => void;
	private resizeCallback(_event: any = null): void {
		this.resizeStageInternal();
	}

	public pause() {
		// store default volume, because can be changed via game
		this._volume = AudioManager.getVolume();
		this._isPaused = true;

		AudioManager.setVolume(0);
	}

	public unPause() {
		AudioManager.setVolume(this._volume);
		this._isPaused = false;
	}

	public get stage3Ds(): Stage[] {
		return this._stage3Ds;
	}

	public get isPaused(): boolean {
		return this._isPaused;
	}

	public set isPaused(value: boolean) {
		this._isPaused = value;
	}

	protected main_loop(dt: number) {
		if (this._isPaused || !this._frameRate) {
			return;
		}

		if (this._trapResize) {
			this._avmHandler && this._avmHandler.resizeStage();
			this._trapResize = false;
		}

		if (!this._avmHandler) {
			throw ('error - can not render when no avm-stage is available');
		}

		const frameMarker: number = Math.floor(1000 / this._frameRate);
		this._time += Math.min(dt, frameMarker);

		if (this._time >= frameMarker) {
			this._currentFps++;

			this.showNextFrame(this._time);
			this._time -= frameMarker;
		} else if (this._requestedRender) {
			FrameScriptManager.execute_queue();
			this._renderer.render();
		}

		this._requestedRender = false;
	}

	public requestRender() {
		this._requestedRender = true;
	}

	protected showNextFrame(dt: number) {
		if (this._isPaused) {
			MovieClipSoundsManager.enterFrame();
			MovieClipSoundsManager.exitFrame();
			return;
		}

		MovieClipSoundsManager.enterFrame();

		if (this.avmTestHandler)
			this.avmTestHandler.dispatchEvents();

		this._mouseManager.fireMouseEvents(this._mousePicker);

		this._avmHandler.enterFrame(dt);

		if (this.avmTestHandler)
			this.avmTestHandler.nextFrame();

		this._renderer.render();

		MovieClipSoundsManager.exitFrame();
	}

	public get align(): StageAlign {
		return this._align;
	}

	public set align(value: StageAlign) {
		if (!this._alignAllowUpdate)
			return;

		this._align = value;

		this.resizeStageInternal(true);
	}

	public get accessibilityImplementation(): any {
		console.log('AVMStage: get accessibilityImplementation not implemented');
		return this._align;
	}

	public set accessibilityImplementation(_value: any) {
		//todo: any is AccessibilityImplementation
		console.log('AVMStage:  accessibilityImplementation not implemented');
	}

	public get color(): number {
		return this.stage3Ds[0].color;
	}

	public set color(value: number) {
		this.stage3Ds[0].color = value;

		// Color setter doesn't do anything, so fix color ourselves
		this._bgRed = ((value >> 16) & 0xff) / 0xff;
		this._bgGreen = ((value >> 8) & 0xff) / 0xff;
		this._bgBlue = (value & 0xff) / 0xff;
		this.stage3Ds[0].clear(this._bgRed, this._bgGreen, this._bgBlue);
	}

	public get frameRate(): number {
		return this._frameRate;
	}

	public set frameRate(value: number) {
		this._frameRate = value;
		MovieClipSoundsManager.frameRate = value;
	}

	public getLocalMouseX(node: ContainerNode): number {
		return node
			.getInverseMatrix3D()
			.transformVector(
				this._renderer.view.unproject(
					this._view.stage.screenX, this._view.stage.screenY, 1000))
			.x;
	}

	public getLocalMouseY(node: ContainerNode): number {
		return node
			.getInverseMatrix3D()
			.transformVector(
				this._renderer.view.unproject(
					this._view.stage.screenX, this._view.stage.screenY, 1000))
			.y;
	}

	public getLocalTouchPoints(node: ContainerNode): Array<TouchPoint> {
		let localPosition: Vector3D;
		const localTouchPoints: Array<TouchPoint> = new Array<TouchPoint>();

		const len: number = this._view.stage.touchPoints.length;
		for (let i: number = 0; i < len; i++) {
			localPosition = node
				.getInverseMatrix3D()
				.transformVector(
					this._renderer.view.unproject(
						this._view.stage.touchPoints[i].x, this._view.stage.touchPoints[i].y, 1000));

			localTouchPoints.push(new TouchPoint(localPosition.x, localPosition.y, this._view.stage.touchPoints[i].id));
		}

		return localTouchPoints;
	}

	public unprojectPoint(point: Point, targetCoordinateSpace: IContainer): Point {

		const localPosition = this._partitionNode.getNode(targetCoordinateSpace)
			.getInverseMatrix3D()
			.transformVector(this._view.unproject(point.x, point.y, 1000));

		return new Point(localPosition.x, localPosition.y);
	}

	public get quality(): StageQuality {
		return this._view.stage.quality;
	}

	public set quality(value: StageQuality) {
		this._view.stage.quality = value;
	}

	public get scaleMode(): StageScaleMode {
		return this._scaleMode;
	}

	public set scaleMode(value: StageScaleMode) {
		if (!this._scaleModeAllowUpdate)
			return;
		this._scaleMode = value;
		this.resizeStageInternal(true);
	}

	public get showFrameRate(): boolean {
		return this._showFrameRate;
	}

	public set showFrameRate(value: boolean) {
		if (value == this._showFrameRate)
			return;

		this._showFrameRate = value;
		if (value) {
			// todo: better make this a class that can show more info (like num of drawcalls etc)
			this._fpsTextField = <HTMLDivElement>document.createElement('div'); // disable in RC
			this._fpsTextField.style.cssFloat = 'none';
			this._fpsTextField.style.backgroundColor = '#000';
			this._fpsTextField.style.position = 'fixed';
			this._fpsTextField.style.top = '5px';
			this._fpsTextField.style.width = '100px';
			this._fpsTextField.style.height = '20px';
			this._fpsTextField.style.right = '5px';
			this._fpsTextField.style.textAlign = 'center';
			this._fpsTextField.style.color = '#ffffff';
			this._fpsTextField.style.fontSize = '16';
			this._fpsTextField.style.visibility = 'hidden';
			this._fpsTextField.innerHTML = '';
			document.body.appendChild(this._fpsTextField);
			this._showFrameRateIntervalID = window.setInterval(() => this.updateFPS(), 999);
		} else {
			if (this._showFrameRateIntervalID != -1) {
				clearInterval(this._showFrameRateIntervalID);
				this._showFrameRateIntervalID = -1;
				document.body.removeChild(this._fpsTextField);
				this._fpsTextField = null;
			}
		}
	}

	public get stageHeight(): number {
		return this._stageHeight;
	}

	public set stageHeight(value: number) {
		this._stageHeight = value;
		this.resizeCallback();
	}

	public get stageWidth(): number {
		return this._stageWidth;
	}

	public set stageWidth(value: number) {
		this._stageWidth = value;
		this.resizeCallback();
	}
}

// todo: move to own files:

const enum ResourceType {
	GAME = 'GAME',
	FONTS = 'FONTS',
}
export interface IResourceFile {
	resourceType?: ResourceType;
	data?: any;
	path: string;
}
export interface IGameConfig {
	x?: any;
	y?: any;
	w?: any;
	h?: any;
	showFPS?: boolean;
	forceJIT?: boolean;
	files: IResourceFile[];
	externalInterfaceID?: string;
	/**
	 * Maximal scale ratio for stage
	 */
	maxStageScale?: number;
	[key: string]: any;
}
