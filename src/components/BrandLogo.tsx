import logo from '../assets/qtools.svg';

export function BrandLogo({ large = false }: { large?: boolean }) {
  return <img className={`brand-icon${large ? ' large' : ''}`} src={logo} alt="" aria-hidden="true" draggable={false} />;
}
