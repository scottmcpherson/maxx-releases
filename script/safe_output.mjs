const disconnectedOutputCodes = new Set([
  "EIO",
  "EPIPE",
  "ERR_STREAM_DESTROYED",
  "ERR_STREAM_WRITE_AFTER_END",
]);

export function outputErrorCode(error) {
  return error && typeof error === "object" && "code" in error
    ? String(error.code)
    : null;
}

export function isDisconnectedOutputError(error) {
  return disconnectedOutputCodes.has(outputErrorCode(error));
}

/**
 * Terminal output is diagnostic, never authoritative. A closed PTY must not
 * prevent cleanup or crash a long-running development process.
 */
export function createSafeOutput(stream) {
  let writable = true;
  let lastError = null;

  const handleError = (error) => {
    lastError = error;
    writable = false;
  };

  stream.on?.("error", handleError);

  return {
    write(value) {
      if (!writable) return false;
      try {
        stream.write(String(value), (error) => {
          if (error) handleError(error);
        });
        return true;
      } catch (error) {
        handleError(error);
        return false;
      }
    },
    get writable() {
      return writable;
    },
    get lastError() {
      return lastError;
    },
  };
}

