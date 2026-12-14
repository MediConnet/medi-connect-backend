-- Contador de contactos por proveedor.
--
-- Los paneles de laboratorio, farmacia, ambulancia e insumos tienen una
-- tarjeta de "Contactos" o "Interacciones" que siempre mostraba 0, porque no
-- existia ningun lugar donde guardar esos toques. La app ahora avisa cada vez
-- que el paciente pulsa llamar, WhatsApp o mapa, y se acumulan aqui.
--
-- 0 por defecto: los proveedores existentes empiezan sin contactos.

ALTER TABLE "providers"
  ADD COLUMN IF NOT EXISTS "contact_clicks" INTEGER DEFAULT 0;
