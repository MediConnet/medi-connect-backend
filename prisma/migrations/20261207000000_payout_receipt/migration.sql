-- Comprobante de transferencia en los pagos a medicos y centros esteticos.
--
-- Hasta ahora el admin marcaba los pagos como pagados sin dejar evidencia de la
-- transferencia. Ahora debe subir la imagen del comprobante y se guarda aqui su
-- URL, para que el medico o centro estetico pueda verla en su seccion de pagos.
--
-- Nullable: los payouts existentes no tienen comprobante.

ALTER TABLE "payouts" ADD COLUMN IF NOT EXISTS "receipt_url" TEXT;
