/**
 * Dispatch board strings (EN + FR).
 * Registered by the parent in `src/lib/i18n/fragments.ts`.
 */
const fragment = {
  en: {
    dispatch: {
      title: 'Dispatch',
      emptyTitle: 'No jobs today',
      emptyDesc: 'Nothing scheduled for this day. Add a job to get the day moving.',
      newJob: 'New job',
      emptyColumn: 'No jobs here',
      startJob: 'Start job',
      completeJob: 'Complete',
      assignTech: 'Assign technician',
      unassigned: 'Unassigned',
      noTeam: 'No team yet',
      viewDetails: 'View job details',
      callCustomer: 'Call customer',
      selectDate: 'Select date',
      routeTitle: 'Route order',
      routeHint: 'Suggested visit order for the day, nearest first. Display only, it never changes job times or assignments.',
      routeFromShop: 'from shop',
      routeFromPrev: 'from previous stop',
      routeUnorderedTitle: 'No location',
      // Tail jobs may HAVE an address that geocoding could not locate
      // (2026-12-13): the hint must cover both cases, not claim the
      // address is missing when it is sitting on the job.
      routeUnorderedHint:
        'These jobs have no address, or their address could not be located. Add a full street address to include them in route order.',
    },
    nav: {
      dispatch: 'Dispatch',
    },
  },
  fr: {
    dispatch: {
      title: 'Répartition',
      emptyTitle: 'Aucun travail aujourd’hui',
      emptyDesc: 'Rien de planifié pour ce jour. Ajoutez un travail pour démarrer la journée.',
      newJob: 'Nouveau travail',
      emptyColumn: 'Aucun travail ici',
      startJob: 'Démarrer',
      completeJob: 'Terminer',
      assignTech: 'Assigner un technicien',
      unassigned: 'Non assigné',
      noTeam: 'Pas encore d’équipe',
      viewDetails: 'Voir les détails',
      callCustomer: 'Appeler le client',
      selectDate: 'Choisir une date',
      routeTitle: 'Ordre de tournée',
      routeHint: 'Ordre de visite suggéré pour la journée, du plus proche au plus loin. Affichage seulement, il ne change jamais les heures ni les assignations.',
      routeFromShop: 'depuis l’atelier',
      routeFromPrev: 'depuis l’arrêt précédent',
      routeUnorderedTitle: 'Sans emplacement',
      routeUnorderedHint:
        'Ces travaux n’ont pas d’adresse, ou leur adresse n’a pas pu être localisée. Ajoutez une adresse complète pour les inclure dans l’ordre de tournée.',
    },
    nav: {
      dispatch: 'Répartition',
    },
  },
} as const;

export default fragment;
