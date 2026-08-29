import { useEffect, useState } from "react";
import { ipc, mediaURL } from "../ipc";
import { isLocalHost } from "../host/session";
import { MessageMedia as MessageMediaValue, MessageMediaKind } from "../media";
import { objectURLFromBase64, scheduleMediaLoad, type RevocableMediaURL } from "../mediaLifecycle";
import { Alert, AlertDescription, AlertTitle } from "./ui/alert";
import { Skeleton } from "./ui/skeleton";
import { attachmentKind } from "../attachmentFormats";
import { browserArtifactDataURL, browserArtifactID } from "../browser";
import { useViewportMedia } from "./useViewportMedia";
import { rendererSafeModeEnabled } from "../rendererRecovery";
import {
  mediaDimensionKey,
  mediaFrameStyle,
  pngDimensionsFromBase64,
  readMediaDimensions,
  rememberMediaDimensions,
  type MediaDimensions,
} from "../mediaDimensions";

interface RenderSource {
  url: string;
  kind: MessageMediaKind;
  displayName: string;
  resource?: RevocableMediaURL;
  dimensions?: MediaDimensions;
}

const MEDIA_FAILURE_RETRY_MS = 30_000;
const mediaFailures = new Map<string, { message: string; retryAt: number }>();

function mediaFailureKey(projectID: string, threadID: string, hostID: string | undefined, destination: string): string {
  return `${hostID ?? "local"}\u0000${projectID}\u0000${threadID}\u0000${destination}`;
}

function mediaFailureMessage(reason: unknown): string {
  if (typeof reason === "string") return reason;
  if (reason instanceof Error && reason.message) return reason.message;
  return "Could not load media";
}

export function MessageMedia({
  media,
  projectID,
  threadID,
  hostID,
}: {
  media: MessageMediaValue;
  projectID: string;
  threadID: string;
  hostID?: string;
}) {
  const { altText, destination, kind } = media;
  const dimensionKey = mediaDimensionKey(hostID, projectID, threadID, destination);
  const [viewportRef, active] = useViewportMedia();
  const [source, setSource] = useState<RenderSource | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [renderReady, setRenderReady] = useState(false);
  const [mediaDimensions, setMediaDimensions] = useState<MediaDimensions | null>(
    () => readMediaDimensions(dimensionKey),
  );

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    let resolvedSource: RenderSource | null = null;
    setSource(null);
    setError(null);
    setRenderReady(false);
    setMediaDimensions(readMediaDimensions(dimensionKey));
    const failureKey = mediaFailureKey(projectID, threadID, hostID, destination);
    const previousFailure = mediaFailures.get(failureKey);
    if (previousFailure && previousFailure.retryAt > Date.now()) {
      setError(previousFailure.message);
      return;
    }
    mediaFailures.delete(failureKey);
    const scheduled = scheduleMediaLoad(async (): Promise<RenderSource> => {
      const remote = remoteSource(destination, kind, altText);
      if (remote) return remote;
      const embedded = embeddedMediaSource(destination, kind, altText);
      if (embedded) return embedded;
      const browserArtifact = browserArtifactID(destination);
      if (browserArtifact) {
        const content = await ipc.browserUiArtifact(threadID, browserArtifact);
        return {
          // The artifact bytes and destination are immutable. A deterministic
          // data URL lets Chromium reuse one decoded image across transcript
          // remounts instead of filling its cache with a fresh blob URL each
          // time the user revisits the thread.
          url: browserArtifactDataURL(content),
          kind: "image",
          displayName: content.title ?? altText ?? "Browser screenshot",
          dimensions: content.mimeType.toLowerCase() === "image/png"
            ? pngDimensionsFromBase64(content.dataBase64) ?? undefined
            : undefined,
        };
      }
      if (destination.startsWith("attachment:")) {
        const media = await ipc.readMedia(destination.slice("attachment:".length), hostID);
        const resolvedKind = attachmentKind(media.mimeType);
        if (resolvedKind === "file") throw new Error("The attachment is not playable media");
        const resource = objectURLFromBase64(media.mimeType, media.dataBase64);
        return { url: resource.url, kind: resolvedKind, displayName: media.displayName, resource };
      }
      if (isLocalHost(hostID)) {
        const resolved = await ipc.resolveMediaSource(projectID, threadID, destination, hostID);
        return { url: mediaURL(resolved.path), kind: resolved.kind, displayName: resolved.displayName };
      }
      const loaded = await ipc.loadMedia(projectID, threadID, destination, hostID);
      const resource = objectURLFromBase64(loaded.mimeType, loaded.dataBase64);
      return {
        url: resource.url,
        kind: loaded.kind ?? "image",
        displayName: loaded.displayName,
        resource,
      };
    }, (discarded) => discarded.resource?.release());
    void scheduled.promise
      .then((resolved) => {
        resolvedSource = resolved;
        mediaFailures.delete(failureKey);
        if (cancelled) resolved.resource?.release();
        else {
          if (resolved.dimensions) {
            rememberMediaDimensions(dimensionKey, resolved.dimensions);
            setMediaDimensions(resolved.dimensions);
          }
          setSource(resolved);
        }
      })
      .catch((reason: unknown) => {
        if (cancelled || (reason instanceof DOMException && reason.name === "AbortError")) return;
        const message = mediaFailureMessage(reason);
        mediaFailures.set(failureKey, { message, retryAt: Date.now() + MEDIA_FAILURE_RETRY_MS });
        if (!cancelled) setError(message);
      });
    return () => {
      cancelled = true;
      scheduled.cancel();
      resolvedSource?.resource?.release();
    };
  }, [active, altText, destination, dimensionKey, hostID, kind, projectID, threadID]);

  const recordDimensions = (width: number, height: number) => {
    const next = { width, height };
    rememberMediaDimensions(dimensionKey, next);
    setMediaDimensions(next);
    setRenderReady(true);
  };

  let content;
  if (error) {
    content = (
      <Alert variant="destructive" role="status" className="max-w-full">
        <AlertTitle>Could not load {kind}</AlertTitle>
        <AlertDescription title={error}>{destination}</AlertDescription>
      </Alert>
    );
  } else if (rendererSafeModeEnabled) {
    content = (
      <Alert role="status" className="max-w-full">
        <AlertTitle>{kind} paused in safe mode</AlertTitle>
        <AlertDescription>Resume the full transcript to load this media.</AlertDescription>
      </Alert>
    );
  } else if (!source && kind === "audio") {
    content = <Skeleton className="h-14 w-full max-w-[35rem] rounded-xl" aria-label={`Loading ${kind}`} />;
  } else if (!source) {
    content = (
      <Skeleton
        className="max-w-full rounded-xl"
        style={mediaFrameStyle(mediaDimensions, 520)}
        aria-label={`Loading ${kind}`}
      />
    );
  } else {
    const label = altText || source.displayName;
    if (source.kind === "video") {
      content = (
        <figure className="flex max-w-full flex-col items-start gap-1.5" style={mediaFrameStyle(mediaDimensions, 520)}>
          <div className="w-full overflow-hidden rounded-xl border border-border bg-muted" style={{ aspectRatio: mediaFrameStyle(mediaDimensions, 520).aspectRatio }}>
            <video
              className="block size-full object-contain"
              controls
              preload="metadata"
              aria-label={label}
              onLoadedMetadata={(event) => recordDimensions(event.currentTarget.videoWidth, event.currentTarget.videoHeight)}
              onError={() => setError("The video could not be decoded")}
            >
              <source src={source.url} />
            </video>
          </div>
          {altText && <figcaption className="text-xs leading-snug text-muted-foreground">{altText}</figcaption>}
        </figure>
      );
    } else if (source.kind === "audio") {
      content = (
        <figure className="flex w-full max-w-[35rem] flex-col items-start gap-1.5">
          {altText && <figcaption className="text-xs leading-snug text-muted-foreground">{altText}</figcaption>}
          <audio
            className="w-full"
            controls
            preload="metadata"
            aria-label={label}
            onLoadedMetadata={() => setRenderReady(true)}
            onError={() => setError("The audio could not be decoded")}
          >
            <source src={source.url} />
          </audio>
        </figure>
      );
    } else {
      content = (
        <figure className="flex max-w-full flex-col items-start gap-1.5" style={mediaFrameStyle(mediaDimensions, 520)}>
          <div className="w-full overflow-hidden rounded-xl border border-border bg-muted" style={{ aspectRatio: mediaFrameStyle(mediaDimensions, 520).aspectRatio }}>
            <img
              loading="lazy"
              decoding="async"
              className="block size-full object-contain"
              src={source.url}
              alt={label}
              onLoad={(event) => recordDimensions(event.currentTarget.naturalWidth, event.currentTarget.naturalHeight)}
              onError={() => setError("The image could not be decoded")}
            />
          </div>
          {altText && altText !== source.displayName && (
            <figcaption className="text-xs leading-snug text-muted-foreground">{altText}</figcaption>
          )}
        </figure>
      );
    }
  }
  const mediaState = error ? "error" : source && renderReady ? "loaded" : active ? "loading" : "deferred";
  return <div ref={viewportRef} data-media-state={mediaState}>{content}</div>;
}

function remoteSource(destination: string, kind: MessageMediaKind, altText: string): RenderSource | null {
  // Remote and embedded sources stay inside the WebView. Local filesystem
  // destinations always go through the scoped Rust resolver below.
  if (!/^(?:https?:|blob:)/i.test(destination)) return null;
  return {
    url: destination,
    kind,
    displayName: altText || "Media",
  };
}

function embeddedMediaSource(destination: string, kind: MessageMediaKind, altText: string): RenderSource | null {
  const match = /^data:((?:image|video|audio)\/[a-z0-9.+-]+);base64,([a-z0-9+/=\s]+)$/i.exec(destination);
  if (!match) return null;
  const resource = objectURLFromBase64(match[1], match[2].replace(/\s/g, ""));
  return { url: resource.url, kind, displayName: altText || "Media", resource };
}
