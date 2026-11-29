import { NextResponse } from "next/server";
import { getMetaInstagramStatusSummary } from "@/lib/meta/instagram";
import { getStoreMetaChannelsSummary } from "@/lib/meta/store-channels";
import { getMetaWhatsAppStatusSummary } from "@/lib/meta/whatsapp";
import { getAuthenticatedStore } from "@/lib/supabase/store";

export async function GET() {
  const auth = await getAuthenticatedStore();
  if ("errorResponse" in auth) {
    return auth.errorResponse;
  }

  const storeChannels = await getStoreMetaChannelsSummary({
    storeId: auth.store.id,
  });

  return NextResponse.json({
    ...getMetaWhatsAppStatusSummary(),
    instagram: getMetaInstagramStatusSummary(),
    storeChannels,
  });
}
