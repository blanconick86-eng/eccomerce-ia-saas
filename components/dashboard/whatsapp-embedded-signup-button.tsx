"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Script from "next/script";
import { AlertCircle, CheckCircle2, Loader2, MessageCircle } from "lucide-react";
import { useLanguage } from "@/lib/i18n/language-context";
import {
  DEFAULT_META_GRAPH_VERSION,
  type StoreChannelPublicSummary,
} from "@/lib/meta/shared";
import type { Channel } from "@/types/database";

type FacebookLoginResponse = {
  authResponse?: { code?: string } | null;
};

type FacebookLoginOptions = {
  config_id: string;
  response_type: "code";
  override_default_response_type: true;
  extras: { setup: Record<string, never>; version: "v5" };
};

type FacebookSdk = {
  init: (options: {
    appId: string;
    autoLogAppEvents: boolean;
    xfbml: boolean;
    version: string;
  }) => void;
  login: (
    callback: (response: FacebookLoginResponse) => void,
    options: FacebookLoginOptions
  ) => void;
};

type WhatsAppSignupMessage = {
  type?: unknown;
  event?: unknown;
  data?: Record<string, unknown>;
};

declare global {
  interface Window {
    FB?: FacebookSdk;
  }
}

let facebookSdkInitializedAppId: string | null = null;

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

export function WhatsAppEmbeddedSignupButton({
  isAlreadyConnected = false,
  onSuccess,
}: WhatsAppEmbeddedSignupButtonProps) {
  const { t } = useLanguage();
  const copy = t.dashboard.channels.whatsappSection.embeddedSignup;

  const appId = process.env.NEXT_PUBLIC_META_APP_ID?.trim() ?? "";
  const configId = process.env.NEXT_PUBLIC_META_EMBEDDED_CONFIG_ID?.trim() ?? "";
  const graphVersion =
    process.env.NEXT_PUBLIC_META_GRAPH_VERSION?.trim() ||
    DEFAULT_META_GRAPH_VERSION;

  const [isRedirecting, setIsRedirecting] = useState(false);
  const [isCompletingSetup, setIsCompletingSetup] = useState(false);
  const [isSdkReady, setIsSdkReady] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [twoStepPin, setTwoStepPin] = useState("");
  const [connectedResult, setConnectedResult] = useState<{
    phoneNumberId: string;
    wabaId: string | null;
  } | null>(null);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const hasHandledRedirectRef = useRef(false);
  const signupMessageHandlerRef =
    useRef<((event: MessageEvent) => void) | null>(null);
  const signupAttemptCleanupRef = useRef<(() => void) | null>(null);

  const initializeFacebookSdk = useCallback(() => {
    const facebookSdk = window.FB;
    if (!facebookSdk || !appId) {
      return;
    }

    try {
      if (facebookSdkInitializedAppId && facebookSdkInitializedAppId !== appId) {
        setErrorMessage(copy.genericError);
        return;
      }

      if (!facebookSdkInitializedAppId) {
        facebookSdk.init({
          appId,
          autoLogAppEvents: true,
          xfbml: false,
          version: graphVersion,
        });
        facebookSdkInitializedAppId = appId;
      }

      setIsSdkReady(true);
    } catch {
      setErrorMessage(copy.sdkLoadError);
    }
  }, [appId, copy.genericError, copy.sdkLoadError, graphVersion]);

  useEffect(
    () => () => {
      signupAttemptCleanupRef.current?.();
      signupAttemptCleanupRef.current = null;
    },
    []
  );

  // Reset loading state if user navigates back from Facebook OAuth via bfcache
  useEffect(() => {
    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        setIsRedirecting(false);
      }
    };

    window.addEventListener("pageshow", handlePageShow);
    return () => {
      window.removeEventListener("pageshow", handlePageShow);
    };
  }, []);

  // Read `?whatsapp=connected` / `?whatsapp_error=...` returned by the OAuth callback
  useEffect(() => {
    if (hasHandledRedirectRef.current) {
      return;
    }

    const currentUrl = new URL(window.location.href);
    const whatsappParam = currentUrl.searchParams.get("whatsapp")?.trim() ?? "";
    const whatsappErrorParam =
      currentUrl.searchParams.get("whatsapp_error")?.trim() ?? "";
    const phoneNumberIdParam =
      currentUrl.searchParams.get("phone_number_id")?.trim() ?? "";
    const wabaIdParam =
      currentUrl.searchParams.get("waba_id")?.trim() || null;

    if (whatsappParam !== "connected" && !whatsappErrorParam) {
      return;
    }

    const frameId = requestAnimationFrame(() => {
      if (hasHandledRedirectRef.current) {
        return;
      }
      hasHandledRedirectRef.current = true;

      currentUrl.searchParams.delete("whatsapp");
      currentUrl.searchParams.delete("whatsapp_error");
      currentUrl.searchParams.delete("phone_number_id");
      currentUrl.searchParams.delete("waba_id");

      const remainingSearch = currentUrl.searchParams.toString();
      const cleanRelativeUrl = `${currentUrl.pathname}${
        remainingSearch ? `?${remainingSearch}` : ""
      }${currentUrl.hash}`;
      window.history.replaceState({}, "", cleanRelativeUrl);

      if (whatsappErrorParam) {
        setErrorMessage(whatsappErrorParam);
        setConnectedResult(null);
      } else if (whatsappParam === "connected") {
        setErrorMessage(null);
        setConnectedResult({
          phoneNumberId: phoneNumberIdParam,
          wabaId: wabaIdParam,
        });
        onSuccess?.({
          phoneNumberId: phoneNumberIdParam,
          wabaId: wabaIdParam,
        });
      }

      containerRef.current?.scrollIntoView({
        behavior: "smooth",
        block: "center",
      });
    });

    return () => {
      cancelAnimationFrame(frameId);
    };
  }, [onSuccess]);

  const handleStartEmbeddedSignup = () => {
    if (isRedirecting) {
      return;
    }

    setErrorMessage(null);
    setConnectedResult(null);

    const trimmedPin = twoStepPin.trim();
    if (trimmedPin.length > 0 && !/^\d{6}$/.test(trimmedPin)) {
      setErrorMessage(copy.pinValidationError);
      return;
    }
    if (!isAlreadyConnected && !trimmedPin) {
      setErrorMessage(copy.pinRequiredError);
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
      setErrorMessage(
        `${copy.missingEnvErrorPrefix} ${missingVars.join(", ")}.`
      );
      return;
    }

    const facebookSdk = window.FB;
    if (!facebookSdk || !isSdkReady) {
      setErrorMessage(copy.sdkLoadError);
      return;
    }

    setIsRedirecting(true);
    setIsCompletingSetup(false);

    let authorizationCode = "";
    let sessionInfo: {
      phoneNumberId: string;
      wabaId: string;
    } | null = null;
    let signupFinished = false;
    let requestStarted = false;
    let attemptCancelled = false;
    let missingCodeTimeout: number | null = null;
    let signupAttemptTimeout: number | null = null;
    let messageHandler: ((event: MessageEvent) => void) | null = null;

    const cleanupMessageListener = () => {
      attemptCancelled = true;
      if (missingCodeTimeout !== null) {
        window.clearTimeout(missingCodeTimeout);
        missingCodeTimeout = null;
      }
      if (signupAttemptTimeout !== null) {
        window.clearTimeout(signupAttemptTimeout);
        signupAttemptTimeout = null;
      }
      if (messageHandler) {
        window.removeEventListener("message", messageHandler);
        if (signupMessageHandlerRef.current === messageHandler) {
          signupMessageHandlerRef.current = null;
        }
      }
      if (signupAttemptCleanupRef.current === cleanupMessageListener) {
        signupAttemptCleanupRef.current = null;
      }
    };
    signupAttemptCleanupRef.current = cleanupMessageListener;

    const failAttempt = (message: string) => {
      if (requestStarted || attemptCancelled) {
        return;
      }
      attemptCancelled = true;
      cleanupMessageListener();
      setIsRedirecting(false);
      setIsCompletingSetup(false);
      setErrorMessage(message || copy.genericError);
    };

    const completeWhenReady = async () => {
      const code = authorizationCode;
      const signupSession = sessionInfo;
      if (requestStarted || attemptCancelled || !code || !signupSession) {
        return;
      }

      requestStarted = true;
      cleanupMessageListener();
      setIsCompletingSetup(true);
      setErrorMessage(null);

      try {
        const response = await fetch("/api/integrations/meta/embedded-signup", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            code,
            phone_number_id: signupSession.phoneNumberId,
            messaging_account_id: signupSession.wabaId,
            pin: trimmedPin,
          }),
        });

        const result = (await response.json().catch(() => ({}))) as {
          ok?: boolean;
          error?: string;
          phone_number_id?: string;
          waba_id?: string | null;
          storeChannel?: StoreChannelPublicSummary;
          inboxChannel?: Channel;
        };

        if (!response.ok || !result.ok) {
          throw new Error(result.error || copy.genericError);
        }

        const phoneNumberId = result.phone_number_id?.trim() ?? "";
        const wabaId = result.waba_id?.trim() || signupSession.wabaId || null;
        setConnectedResult({ phoneNumberId, wabaId });
        onSuccess?.({
          phoneNumberId,
          wabaId,
          ...(result.storeChannel ? { storeChannel: result.storeChannel } : {}),
          ...(result.inboxChannel ? { inboxChannel: result.inboxChannel } : {}),
        });
      } catch (error) {
        setConnectedResult(null);
        setErrorMessage(
          error instanceof Error ? error.message : copy.genericError
        );
      } finally {
        setIsRedirecting(false);
        setIsCompletingSetup(false);
      }
    };

    messageHandler = (event: MessageEvent) => {
      let origin: URL;
      try {
        origin = new URL(event.origin);
      } catch {
        return;
      }

      const hostname = origin.hostname.toLowerCase();
      if (
        origin.protocol !== "https:" ||
        (hostname !== "facebook.com" && !hostname.endsWith(".facebook.com"))
      ) {
        return;
      }

      let signupEvent: WhatsAppSignupMessage | null = null;
      try {
        const parsed =
          typeof event.data === "string" ? JSON.parse(event.data) : event.data;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          signupEvent = parsed as WhatsAppSignupMessage;
        }
      } catch {
        return;
      }

      if (signupEvent?.type !== "WA_EMBEDDED_SIGNUP") {
        return;
      }

      const eventName =
        typeof signupEvent.event === "string" ? signupEvent.event : "";
      const data = signupEvent.data ?? {};

      if (eventName === "CANCEL") {
        const step =
          typeof data.current_step === "string" ? ` (${data.current_step})` : "";
        failAttempt(`${copy.cancelledError}${step}`);
        return;
      }

      if (eventName === "ERROR") {
        const details =
          typeof data.error_message === "string" ? data.error_message : "";
        failAttempt(details || copy.genericError);
        return;
      }

      if (!eventName.startsWith("FINISH")) {
        return;
      }

      const firstId = (value: unknown): string => {
        if (typeof value === "string") {
          return value.trim();
        }
        if (Array.isArray(value)) {
          return (
            value
              .find((item) => typeof item === "string" && item.trim())
              ?.trim() ?? ""
          );
        }
        return "";
      };

      sessionInfo = {
        phoneNumberId: firstId(data.phone_number_id),
        wabaId:
          firstId(data.messaging_account_ids) ||
          firstId(data.waba_id) ||
          firstId(data.waba_ids),
      };
      signupFinished = true;
      void completeWhenReady();
    };

    window.addEventListener("message", messageHandler);
    signupMessageHandlerRef.current = messageHandler;
    signupAttemptTimeout = window.setTimeout(
      () => failAttempt(copy.loginTimeoutError),
      5 * 60 * 1000
    );

    try {
      facebookSdk.login(
        (response) => {
          const returnedCode = response.authResponse?.code?.trim() ?? "";
          if (!returnedCode) {
            missingCodeTimeout = window.setTimeout(() => {
              failAttempt(
                signupFinished
                  ? copy.authorizationCodeMissing
                  : copy.cancelledError
              );
            }, 3000);
            return;
          }
          authorizationCode = returnedCode;
          void completeWhenReady();
        },
        {
          config_id: configId,
          response_type: "code",
          override_default_response_type: true,
          extras: {
            setup: {},
            version: "v5",
          },
        }
      );
    } catch {
      failAttempt(copy.genericError);
    }
  };

  return (
    <div
      ref={containerRef}
      className="mt-4 rounded-xl border border-emerald-300/90 bg-gradient-to-br from-emerald-50/90 via-white to-emerald-50/40 p-4 shadow-2xs"
    >
      <Script
        id="meta-facebook-sdk"
        src="https://connect.facebook.net/en_US/sdk.js"
        strategy="afterInteractive"
        onReady={initializeFacebookSdk}
        onError={() => setErrorMessage(copy.sdkLoadError)}
      />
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
              disabled={isRedirecting}
              value={twoStepPin}
              onChange={(event) =>
                setTwoStepPin(event.target.value.replace(/\D/g, "").slice(0, 6))
              }
              placeholder={copy.pinPlaceholder}
              aria-label={copy.pinLabel}
              className="mt-1.5 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm tracking-[0.35em] text-slate-900 shadow-xs outline-none transition focus:border-emerald-500 focus:ring-2 focus:ring-emerald-200 disabled:bg-slate-50"
            />
            <span className="mt-1 block font-normal leading-relaxed text-slate-500">
              {copy.pinHelper}
            </span>
          </label>
        </div>

        <button
          type="button"
          disabled={isRedirecting || (Boolean(appId) && !isSdkReady)}
          onClick={handleStartEmbeddedSignup}
          className="inline-flex shrink-0 items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-2.5 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {isRedirecting ? (
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          ) : (
            <MessageCircle className="h-4 w-4" aria-hidden="true" />
          )}
          <span>
            {isRedirecting
              ? isCompletingSetup
                ? copy.completingSetup
                : copy.loadingPopup
              : isAlreadyConnected
                ? copy.reconnectBtn
                : copy.connectBtn}
          </span>
        </button>
      </div>

      {isRedirecting && (
        <div
          role="status"
          className="mt-3 flex items-center gap-2 rounded-xl border border-emerald-200 bg-white px-3.5 py-2.5 text-xs font-medium text-emerald-900"
        >
          <Loader2
            className="h-4 w-4 shrink-0 animate-spin text-emerald-600"
            aria-hidden="true"
          />
          <span>
            {isCompletingSetup ? copy.completingSetup : copy.loadingPopup}
          </span>
        </div>
      )}

      {isRedirecting && !isCompletingSetup && (
        <p className="mt-2 text-xs leading-relaxed text-slate-500">
          {copy.popupHint}
        </p>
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

          {(connectedResult.phoneNumberId || connectedResult.wabaId) && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              {connectedResult.phoneNumberId && (
                <span>
                  <strong>{copy.connectedPhoneLabel}:</strong>{" "}
                  <code className="rounded bg-white px-1.5 py-0.5 font-mono font-semibold text-emerald-900 ring-1 ring-emerald-200">
                    {connectedResult.phoneNumberId}
                  </code>
                </span>
              )}
              {connectedResult.wabaId && (
                <span>
                  <strong>{copy.connectedWabaLabel}:</strong>{" "}
                  <code className="rounded bg-white px-1.5 py-0.5 font-mono font-semibold text-emerald-900 ring-1 ring-emerald-200">
                    {connectedResult.wabaId}
                  </code>
                </span>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
