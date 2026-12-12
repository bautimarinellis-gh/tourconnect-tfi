import React from 'react';

/**
 * Campo trampa (honeypot) contra bots: queda fuera de la vista y del orden de
 * tabulación, así que una persona nunca lo completa. Los bots que llenan
 * todos los inputs sí, y el servidor descarta esa solicitud.
 */
export const CampoTrampa = ({ value, onChange }) => (
  <div
    aria-hidden="true"
    style={{ position: 'absolute', left: '-10000px', top: 'auto', width: 1, height: 1, overflow: 'hidden' }}
  >
    <label htmlFor="sitio_web">No completar este campo</label>
    <input
      id="sitio_web"
      name="sitio_web"
      type="text"
      tabIndex={-1}
      autoComplete="off"
      value={value}
      onChange={(e) => onChange(e.target.value)}
    />
  </div>
);
