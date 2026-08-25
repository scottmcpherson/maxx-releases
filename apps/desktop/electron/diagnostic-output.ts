export interface DiagnosticOutput {
  write(value: string): boolean;
  readonly writable: boolean;
  readonly lastError: unknown;
}

/**
 * stdout/stderr may be disconnected when a development terminal or launching
 * shell goes away. Diagnostic output must never become a main-process crash.
 */
export function createDiagnosticOutput(stream: NodeJS.WritableStream): DiagnosticOutput {
  let writable = true;
  let lastError: unknown = null;

  const handleError = (error: unknown) => {
    lastError = error;
    writable = false;
  };

  stream.on("error", handleError);

  return {
    write(value) {
      if (!writable) return false;
      try {
        stream.write(value, (error?: Error | null) => {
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

