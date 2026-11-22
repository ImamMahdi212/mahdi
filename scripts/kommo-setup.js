'use strict';

/**
 * Prepara la cuenta de Kommo para Sofía:
 *  - crea el pipeline "Moné Gardens · Sofía" con las etapas del embudo (si no existe),
 *  - agrega las etapas que falten,
 *  - crea los campos personalizados del lead,
 *  - lista los usuarios para elegir a los asesores responsables.
 *
 * Uso: npm run kommo:setup   (requiere KOMMO_SUBDOMAIN y KOMMO_ACCESS_TOKEN de un administrador)
 */
require('dotenv').config();
const kommo = require('../kommo');

(async () => {
  if (!kommo.isConfigured()) {
    console.error('Faltan KOMMO_SUBDOMAIN y/o KOMMO_ACCESS_TOKEN en el .env');
    process.exit(1);
  }
  try {
    const res = await kommo.setupAccount();
    console.log('\n✅ Kommo listo');
    console.log(`Pipeline: ${res.pipelineName} (id ${res.pipelineId})${res.pipeline ? ' — creado' : ' — ya existía'}`);
    console.log(`Etapas agregadas: ${res.etapas.length ? res.etapas.join(', ') : 'ninguna (ya estaban)'}`);
    console.log(`Campos creados: ${res.campos.length ? res.campos.join(', ') : 'ninguno (ya estaban)'}`);

    try {
      const users = await kommo.listUsers();
      console.log('\nUsuarios de Kommo (para KOMMO_RESPONSIBLE_USER_IDS):');
      for (const u of users) console.log(`  ${u.id}  ${u.name}${u.email ? ` <${u.email}>` : ''}`);
    } catch (err) {
      console.log(`\nNo se pudo listar usuarios (requiere token de administrador): ${err.message}`);
    }

    console.log('\nAgrega a tu .env:');
    console.log(`KOMMO_PIPELINE_ID=${res.pipelineId}`);
    console.log('KOMMO_RESPONSIBLE_USER_IDS=<ids de los asesores separados por coma>');
    process.exit(0);
  } catch (err) {
    console.error(`\n❌ ${err.message}`);
    if (err.status === 401) console.error('El token no es válido o expiró. Genera uno nuevo en Kommo > Ajustes > Integraciones.');
    if (err.status === 403) console.error('El token debe ser de un usuario administrador para crear el pipeline y los campos.');
    process.exit(1);
  }
})();
