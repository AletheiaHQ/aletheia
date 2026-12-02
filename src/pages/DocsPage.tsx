import { Section } from '../components/Section';
import { Methodology } from '../components/Methodology';
import { mount as common } from '../widgets/common';
import howHtml from '../sections/howworks.html?raw';
import trustHtml from '../sections/trust.html?raw';
import faqHtml from '../sections/faq.html?raw';
import trustLaunchHtml from '../sections-launch/trust.html?raw';
import faqLaunchHtml from '../sections-launch/faq.html?raw';
import { useSession } from '../wallet/session';

/** Docs page: how it works, the full methodology, why trust it, FAQ. */
export default function DocsPage() {
  // the launch versions of Trust and FAQ talk about holders and connecting; they only show once the token exists
  const { launched } = useSession();
  return (
    <>
      <Section html={howHtml} widgets={[common]} />
      <Methodology />
      <Section key={'t' + launched} html={launched ? trustLaunchHtml : trustHtml} widgets={[common]} />
      <Section key={'f' + launched} html={launched ? faqLaunchHtml : faqHtml} widgets={[common]} />
    </>
  );
}
