// Arena rules shown on court pages, on /rules, and agreed to before payment.
// Change RULES_VERSION whenever the wording changes: the version a customer
// agreed to is stored on their payment attempt.
export const RULES_VERSION = '2026-12-28'

export const RULES_TAGLINE = 'Respect the game. Respect the space.'

export const ARENA_RULES: { title: string; text: string }[] = [
  { title: 'Respect everyone', text: 'Treat players, coaches, officials, staff and spectators with respect.' },
  { title: 'Proper sports attire', text: 'Non-marking indoor sports shoes and appropriate athletic clothing are mandatory.' },
  { title: 'Keep the court clean', text: 'No food, chewing gum, glass bottles or sugary drinks on the court.' },
  { title: 'Protect the facility', text: 'Do not damage equipment, flooring, hoops or other arena property.' },
  { title: 'Play safe and fair', text: 'No fighting, bullying, abusive language, dangerous play or harassment.' },
  { title: 'Respect court bookings', text: 'Use the court only during your allocated time and follow staff instructions.' },
  { title: 'Authorized access only', text: 'Only players, coaches and authorized personnel are allowed on the court.' },
  { title: 'Supervise children', text: 'Parents and guardians must ensure children are appropriately supervised.' },
  { title: 'Report injuries and damage', text: 'Immediately inform arena staff about accidents or unsafe conditions.' },
  { title: 'Follow arena policies', text: 'Respect safety instructions, emergency procedures and management decisions.' },
  { title: 'No smoking or alcohol', text: 'Smoking, vaping, alcohol consumption and entering the arena under the influence of alcohol or drugs are strictly prohibited within the facility premises.' },
]
