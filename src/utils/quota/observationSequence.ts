let observationSequence = 0;

/** Process-wide arrival order for quota responses; loading markers never consume a value. */
export const nextQuotaObservationSequence = (): number => {
  observationSequence += 1;
  return observationSequence;
};
