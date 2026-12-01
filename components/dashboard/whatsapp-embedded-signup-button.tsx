"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, CheckCircle2, Loader2, MessageCircle } from "lucide-react";
import { useLanguage } from "@/lib/i18n/language-context";
import {
  DEFAULT_META_GRAPH_VERSION,
  type StoreChannelPublicSummary,
} from "@/lib/meta/shared";
import type { Channel } from "@/types/database";

export type FacebookInitParams = {
  appId: string;
  autoLogAppEvents?: boolean;
  xfbml?: boolean;
  version: string;
};

export type FacebookAuthResponse = {
  code?: string;
  accessToken?: string;
  userID?: string;
  expiresIn?: number;
};

export type FacebookLoginResponse = {
  status?: "connected" | "not_authorized" | "unknown" | string;
  authResponse?: FacebookAuthResponse | null;
};

export type FacebookEmbeddedSignupOptions = {
  config_id: string;
  response_type: "code";
  override_default_response_type: boolean;
  redirect_uri?: never;
  extras: {
    setup: Record<string, unknown>;
  };
};

export type FacebookSdk = {
  init: (params: FacebookInitParams) => void;
  login: (
    callback: (response: FacebookLoginResponse) => void,
    options: FacebookEmbeddedSignupOptions
  ) => void;
};

declare global {
  interface Window {
    FB?: FacebookSdk;
    fbAsyncInit?: () => void;
  }
}

type WaEmbeddedSignupMessagePayload = {
  type?: string;
  event?: string;
  data?: {
    phone_number_id?: string;
    waba_id?: string;
    business_id?: string;
    current_step?: string;
    error_message?: string;
    error_id?: string;
  };
};

type EmbeddedSessionInfo = {
  received: boolean;
  phoneNumberId: string;
  wabaId: string;
};

export type EmbeddedSignupSuccessPayload = {
  phoneNumberId: string;
  wabaId: string | null;
  storeChannel?: StoreChannelPublicSummary;
  inboxChannel?: Channel;
};

type WhatsAppEmbeddedSignupButtonProps = {
  isAlreadyConnected?: boolean;
  onSuccess?: (payload: EmbeddedSignupSuccessPayload) => void;
};

const FACEBOOK_SDK_SRC = "https://connect.facebook.net/en_US/sdk.js";
const FACEBOOK_SDK_SCRIPT_ID = "facebook-jssdk-storeone";
const META_GRAPH_VERSION = DEFAULT_META_GRAPH_VERSION;
const POST_MESSAGE_FALLBACK_MS = 2_500;

let sdkLoadPromise: Promise<FacebookSdk> | null = null;
let initializedAppId: string | null = null;

function loadAndInitFacebookSdk(appId: string): Promise<FacebookSdk> {
  if (typeof window === "undefined") {
    return Promise.reject(new Error("Window is not available"));
  }

  if (window.FB) {
    if (initializedAppId !== appId) {
      window.FB.init({
        appId,
        autoLogAppEvents: true,
        xfbml: true,
        version: META_GRAPH_VERSION,
      });
      initializedAppId = appId;
    }
    return Promise.resolve(window.FB);
  }

  if (sdkLoadPromise) {
    return sdkLoadPromise;
  }

  sdkLoadPromise = new Promise<FacebookSdk>((resolve, reject) => {
    window.fbAsyncInit = () => {
      if (!window.FB) {
        sdkLoadPromise = null;
        reject(new Error("window.FB was not defined after sdk.js loaded"));
        return;
      }

      window.FB.init({
        appId,
        autoLogAppEvents: true,
        xfbml: true,
        version: META_GRAPH_VERSION,
      });
      initializedAppId = appId;
      resolve(window.FB);
    };

    const existingScript = document.getElementById(
      FACEBOOK_SDK_SCRIPT_ID
    ) as HTMLScriptElement | null;

    if (existingScript) {
      existingScript.addEventListener(
        "error",
        () => {
          sdkLoadPromise = null;
          reject(new Error("Failed to load Facebook SDK script"));
        },
        { once: true }
      );
      return;
    }

    const script = document.createElement("script");
    script.id = FACEBOOK_SDK_SCRIPT_ID;
    script.src = FACEBOOK_SDK_SRC;
    script.async = true;
    script.defer = true;
    script.crossOrigin = "anonymous";
    script.onerror = () => {
      sdkLoadPromise = null;
      script.remove();
      reject(new Error("Failed to load Facebook SDK script"));
    };

    document.body.appendChild(script);
  });

  return sdkLoadPromise;
}

function parseEmbeddedSignupMessage(
  rawData: unknown
): WaEmbeddedSignupMessagePayload | null {
  if (!rawData) return null;

  if (typeof rawData === "string") {
    const trimmed = rawData.trim();
    if (!trimmed.startsWith("{")) return null;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as WaEmbeddedSignupMessagePayload;
      }
      return null;
    } catch {
      return null;
    }
  }

  if (typeof rawData === "object" && !Array.isArray(rawData)) {
    return rawData as WaEmbeddedSignupMessagePayload;
  }

  return null;
}

function isTrustedMetaOrigin(origin: string): boolean {
  try {
    const parsedOrigin = new URL(origin);
    return (
      parsedOrigin.protocol === "https:" &&
      (parsedOrigin.hostname === "facebook.com" ||
        parsedOrigin.hostname.endsWith(".facebook.com"))
    );
  } catch {
    return false;
  }
}

export function WhatsAppEmbeddedSignupButton({
  isAlreadyConnected = false,
  onSuccess,
}: WhatsAppEmbeddedSignupButtonProps) {
  const { t } = useLanguage();
  const copy = t.dashboard.channels.whatsappSection.embeddedSignup;

  const appId = process.env.NEXT_PUBLIC_META_APP_ID?.trim() ?? "";
  const configId = process.env.NEXT_PUBLIC_META_EMBEDDED_CONFIG_ID?.trim() ?? "";

  const [step, setStep] = useState<"idle" | "popup" | "submitting">("idle");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [twoStepPin, setTwoStepPin] = useState("");
  const [connectedResult, setConnectedResult] = useState<{
    phoneNumberId: string;
    wabaId: string | null;
  } | null>(null);

  const sessionInfoRef = useRef<EmbeddedSessionInfo>({
    received: false,
    phoneNumberId: "",
    wabaId: "",
  });
  const authCodeRef = useRef<string>("");
  const attemptPinRef = useRef<string>("");
  const hasSubmittedRef = useRef<boolean>(false);
  const activeAttemptRef = useRef<boolean>(false);
  const fallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearFallbackTimer = useCallback(() => {
    if (fallbackTimerRef.current) {
      clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = null;
    }
  }, []);

  // Preload Facebook SDK quietly when env vars are present
  useEffect(() => {
    if (!appId) return;
    void loadAndInitFacebookSdk(appId).catch(() => {
      // Handled explicitly when user clicks the button
    });
  }, [appId]);

  const submitToBackend = useCallback(
    async (params: {
      code: string;
      phoneNumberId: string;
      wabaId: string;
      pin: string;
    }) => {
      if (hasSubmittedRef.current) {
        return;
      }
      hasSubmittedRef.current = true;
      clearFallbackTimer();
      setStep("submitting");
      setErrorMessage(null);

      try {
        const response = await fetch(
          "/api/integrations/meta/embedded-signup",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              code: params.code,
              phone_number_id: params.phoneNumberId || undefined,
              waba_id: params.wabaId || undefined,
              pin: params.pin,
            }),
          }
        );

        const payload = (await response.json()) as {
          ok?: boolean;
          phone_number_id?: string;
          waba_id?: string | null;
          storeChannel?: StoreChannelPublicSummary;
          inboxChannel?: Channel;
          error?: string;
        };

        if (!response.ok || !payload.ok || !payload.phone_number_id) {
          setErrorMessage(payload.error || copy.genericError);
          setStep("idle");
          activeAttemptRef.current = false;
          return;
        }

        const connectedPhone = payload.phone_number_id;
        const connectedWaba = payload.waba_id ?? (params.wabaId || null);

        setConnectedResult({
          phoneNumberId: connectedPhone,
          wabaId: connectedWaba,
        });
        setStep("idle");
        activeAttemptRef.current = false;

        onSuccess?.({
          phoneNumberId: connectedPhone,
          wabaId: connectedWaba,
          storeChannel: payload.storeChannel,
          inboxChannel: payload.inboxChannel,
        });
      } catch {
        setErrorMessage(copy.genericError);
        setStep("idle");
        activeAttemptRef.current = false;
      }
    },
    [clearFallbackTimer, copy.genericError, onSuccess]
  );

  const coordinateEventsAndSubmit = useCallback(
    (allowWithoutSessionInfo = false) => {
      if (hasSubmittedRef.current) {
        return;
      }

      const code = authCodeRef.current;
      const session = sessionInfoRef.current;

      if (!code) {
        return;
      }

      if (!session.received && !allowWithoutSessionInfo) {
        return;
      }

      void submitToBackend({
        code,
        phoneNumberId: session.phoneNumberId,
        wabaId: session.wabaId,
        pin: attemptPinRef.current,
      });
    },
    [submitToBackend]
  );

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      if (!isTrustedMetaOrigin(event.origin)) {
        return;
      }

      const parsed = parseEmbeddedSignupMessage(event.data);
      if (!parsed || parsed.type !== "WA_EMBEDDED_SIGNUP") {
        return;
      }

      if (parsed.event === "FINISH" || parsed.event === "FINISH_ONLY_WABA") {
        const phoneNumberId =
          typeof parsed.data?.phone_number_id === "string"
            ? parsed.data.phone_number_id.trim()
            : "";
        const wabaId =
          typeof parsed.data?.waba_id === "string"
            ? parsed.data.waba_id.trim()
            : "";

        sessionInfoRef.current = {
          received: true,
          phoneNumberId,
          wabaId,
        };

        coordinateEventsAndSubmit(false);
        return;
      }

      if (parsed.event === "ERROR" && activeAttemptRef.current) {
        const metaErr = parsed.data?.error_message?.trim();
        if (metaErr) {
          setErrorMessage(metaErr);
        }
        setStep("idle");
        activeAttemptRef.current = false;
        clearFallbackTimer();
        return;
      }

      if (parsed.event === "CANCEL" && activeAttemptRef.current) {
        if (!authCodeRef.current && !hasSubmittedRef.current) {
          setErrorMessage(copy.cancelledError);
          setStep("idle");
          activeAttemptRef.current = false;
          clearFallbackTimer();
        }
      }
    };

    window.addEventListener("message", handleMessage);
    return () => {
      window.removeEventListener("message", handleMessage);
      clearFallbackTimer();
    };
  }, [clearFallbackTimer, coordinateEventsAndSubmit, copy.cancelledError]);

  const handleStartEmbeddedSignup = async () => {
    if (step !== "idle") {
      return;
    }

    setErrorMessage(null);
    setConnectedResult(null);

    if (!/^\d{6}$/.test(twoStepPin)) {
      setErrorMessage(copy.pinValidationError);
      return;
    }

    const missingVars: string[] = [];
    if (!appId) {
      missingVars.push("NEXT_PUBLIC_META_APP_ID");
    }
    if (!configId) {
      missingVars.push("NEXT_PUBLIC_META_EMBEDDED_CONFIG_ID");
    }

    if (missingVars.length > 0) {
      setErrorMessage(`${copy.missingEnvErrorPrefix} ${missingVars.join(", ")}.`);
      return;
    }

    setStep("popup");

    let fb: FacebookSdk;
    try {
      fb = await loadAndInitFacebookSdk(appId);
    } catch {
      setErrorMessage(copy.sdkLoadError);
      setStep("idle");
      return;
    }

    // Reset attempt state right before opening Meta's Embedded Signup dialog
    sessionInfoRef.current = {
      received: false,
      phoneNumberId: "",
      wabaId: "",
    };
    authCodeRef.current = "";
    attemptPinRef.current = twoStepPin;
    hasSubmittedRef.current = false;
    activeAttemptRef.current = true;
    clearFallbackTimer();

    // Must pass a regular non-async function to `FB.login`
    fb.login(
      (response: FacebookLoginResponse) => {
        const code = response?.authResponse?.code?.trim() ?? "";
        if (!code) {
          if (!hasSubmittedRef.current) {
            setErrorMessage((prev) => prev || copy.cancelledError);
            setStep("idle");
            activeAttemptRef.current = false;
            clearFallbackTimer();
          }
          return;
        }

        authCodeRef.current = code;

        if (sessionInfoRef.current.received) {
          coordinateEventsAndSubmit(false);
          return;
        }

        // Wait briefly in case `WA_EMBEDDED_SIGNUP` postMessage arrives right after `FB.login`
        clearFallbackTimer();
        fallbackTimerRef.current = setTimeout(() => {
          coordinateEventsAndSubmit(true);
        }, POST_MESSAGE_FALLBACK_MS);
      },
      {
        config_id: configId,
        response_type: "code",
        override_default_response_type: true,
        extras: {
          setup: {},
        },
      }
    );
  };

  const isBusy = step !== "idle";

  return (
    <div className="mt-4 rounded-xl border border-emerald-300/90 bg-gradient-to-br from-emerald-50/90 via-white to-emerald-50/40 p-4 shadow-2xs">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="max-w-2xl">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold text-slate-900">
              {copy.title}
            </h3>
            <span className="inline-flex items-center rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-semibold text-emerald-900 ring-1 ring-inset ring-emerald-300">
              {copy.recommendedBadge}
            </span>
          </div>
          <p className="mt-1 text-xs leading-relaxed text-slate-600">
            {copy.subtitle}
          </p>
          <label className="mt-3 block max-w-xs text-xs font-medium text-slate-700">
            {copy.pinLabel}
            <input
              type="password"
              inputMode="numeric"
              autoComplete="off"
              maxLength={6}
              value={twoStepPin}
              onChange={(event) =>
                setTwoStepPin(event.target.value.replace(/\D/g, "").slice(0, 6))
              }
              placeholder={copy.pinPlaceholder}
              aria-label={copy.pinLabel}
              className="mt-1.5 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm tracking-[0.35em] text-slate-900 shadow-xs outline-none transition focus:border-emerald-500 focus:ring-2 focus:ring-emerald-200"
            />
            <span className="mt-1 block font-normal leading-relaxed text-slate-500">
              {copy.pinHelper}
            </span>
          </label>
        </div>

        <button
          type="button"
          disabled={isBusy}
          onClick={() => void handleStartEmbeddedSignup()}
          className="inline-flex shrink-0 items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-2.5 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {isBusy ? (
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          ) : (
            <MessageCircle className="h-4 w-4" aria-hidden="true" />
          )}
          <span>
            {step === "popup"
              ? copy.loadingPopup
              : step === "submitting"
                ? copy.completingSetup
                : isAlreadyConnected
                  ? copy.reconnectBtn
                  : copy.connectBtn}
          </span>
        </button>
      </div>

      {isBusy && (
        <div
          role="status"
          className="mt-3 flex items-center gap-2 rounded-xl border border-emerald-200 bg-white px-3.5 py-2.5 text-xs font-medium text-emerald-900"
        >
          <Loader2
            className="h-4 w-4 shrink-0 animate-spin text-emerald-600"
            aria-hidden="true"
          />
          <span>
            {step === "popup" ? copy.loadingPopup : copy.completingSetup}
          </span>
        </div>
      )}

      {errorMessage && (
        <div
          role="alert"
          className="mt-3 flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-medium text-rose-800"
        >
          <AlertCircle
            className="mt-0.5 h-4 w-4 shrink-0 text-rose-600"
            aria-hidden="true"
          />
          <span className="min-w-0 break-words">{errorMessage}</span>
        </div>
      )}

      {connectedResult && (
        <div
          role="status"
          className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-300 bg-emerald-50 px-3.5 py-2.5 text-xs font-medium text-emerald-950"
        >
          <span className="flex items-center gap-2">
            <CheckCircle2
              className="h-4 w-4 shrink-0 text-emerald-600"
              aria-hidden="true"
            />
            <span className="font-semibold">{copy.successTitle}</span>
          </span>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span>
              <strong>{copy.connectedPhoneLabel}:</strong>{" "}
              <code className="rounded bg-white px-1.5 py-0.5 font-mono font-semibold text-emerald-900 ring-1 ring-emerald-200">
                {connectedResult.phoneNumberId}
              </code>
            </span>
            {connectedResult.wabaId && (
              <span>
                <strong>{copy.connectedWabaLabel}:</strong>{" "}
                <code className="rounded bg-white px-1.5 py-0.5 font-mono font-semibold text-emerald-900 ring-1 ring-emerald-200">
                  {connectedResult.wabaId}
                </code>
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
