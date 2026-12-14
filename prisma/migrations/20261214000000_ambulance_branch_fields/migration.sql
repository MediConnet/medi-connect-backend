-- Campos extra del panel de ambulancias.
--
-- El panel ya pedia WhatsApp, tiempo medio de llegada y traslados
-- interprovinciales, pero ninguno se guardaba: no habia columna, asi que al
-- recargar se perdian y el WhatsApp solo reflejaba el telefono de contacto.
--
-- whatsapp_contact queda nulo para los datos antiguos; el backend cae al
-- telefono de contacto cuando no hay valor.

ALTER TABLE "provider_branches"
  ADD COLUMN IF NOT EXISTS "whatsapp_contact" VARCHAR(20);

ALTER TABLE "provider_branches"
  ADD COLUMN IF NOT EXISTS "avg_arrival_minutes" INTEGER;

ALTER TABLE "provider_branches"
  ADD COLUMN IF NOT EXISTS "interprovincial_transfers" BOOLEAN DEFAULT false;
