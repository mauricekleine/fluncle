type FallbackImage = {
  currentSrc?: string;
  hasAttribute: (name: string) => boolean;
  removeAttribute: (name: string) => void;
  src: string;
  tagName?: string;
};

type ErrorTarget = {
  fluncleImageTransformFallback?: boolean;
  addEventListener: (
    type: "error",
    listener: (event: { target: unknown }) => void,
    capture: boolean,
  ) => void;
};

export const MANAGED_FALLBACK_ATTRIBUTE = "data-managed-fallback";

export function imageTransformSource(url: string | undefined): string | undefined {
  const match = url?.match(
    /^https:\/\/www\.fluncle\.com\/artwork\/\d+\/((?:albums|artists|labels)\/[^/?]+\.jpg\?v=\d+)$/,
  );

  return match ? `https://found.fluncle.com/${match[1]}` : undefined;
}

export function installImageTransformFallback(
  root: ErrorTarget,
  sourceOf: (url: string | undefined) => string | undefined,
  managedAttribute: string,
): void {
  if (root.fluncleImageTransformFallback) {
    return;
  }

  root.fluncleImageTransformFallback = true;

  root.addEventListener(
    "error",
    (event) => {
      const image = event.target as FallbackImage | null;

      if (!image || image.tagName !== "IMG" || image.hasAttribute(managedAttribute)) {
        return;
      }

      const source = sourceOf(image.currentSrc || image.src);

      if (!source) {
        return;
      }

      image.removeAttribute("srcset");
      image.removeAttribute("sizes");
      image.src = source;
    },
    true,
  );
}

export const imageTransformFallbackScript = `(${installImageTransformFallback.toString()})(document, ${imageTransformSource.toString()}, ${JSON.stringify(MANAGED_FALLBACK_ATTRIBUTE)});`;
