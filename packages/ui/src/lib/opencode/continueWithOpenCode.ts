import { z } from "zod"
import { runtimeFetch } from "@/lib/runtime-fetch"
import { opencodeClient } from "./client"
import { toModelRef, type Session, type ModelSelection } from "./model"

export async function continueWithOpenCode(id: string, model: ModelSelection, directory?: string | null): Promise<Session> {
  const response = await runtimeFetch(`/api/session/${encodeURIComponent(id)}/backend`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: `ses_${crypto.randomUUID()}`, model: toModelRef(model) }),
  })
  if (!response.ok) {
    const error = await response.json().catch(() => null)
    const parsed = z.object({ error: z.string() }).safeParse(error)
    throw new Error(parsed.success ? parsed.data.error : "Could not switch conversation backend.")
  }
  const result = z.object({ id: z.string().startsWith("ses_") }).parse(await response.json())
  return opencodeClient.getSession(result.id, directory)
}
