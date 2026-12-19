// This text is meant for the recipient. Keep it independent of the sender's
// project, profile, export contents and optional verification details.
const instructions = [
  'Open https://danieldliang.github.io/pavua/ and select the .pavua-share file. Your browser verifies it locally. If you received a project too, select Compare folder or Compare ZIP.',
  'For an independent offline check, download pavua-verify-2.1.0.html from the immutable release below. Open it in Chrome or Edge and select the same share.\nhttps://github.com/danieldliang/pavua/releases/tag/v2.1.0',
  'Review the result and any gaps, then scrub the timeline. Use “Compare expected values” only with details you received separately through a trusted channel.',
].join('\n\n')

export async function offerShareActions(
  canWitness: boolean,
  choose: (...actions: string[]) => PromiseLike<string | undefined>,
  copy: (text: string) => PromiseLike<void>
) {
  const copyInstructions = 'Copy Sharing Instructions'
  const action = await choose(
    'Done',
    copyInstructions,
    'Copy verification details',
    ...(canWitness ? ['Witness on GitHub…'] : [])
  )
  if (action === copyInstructions) await copy(instructions)
  return action
}
