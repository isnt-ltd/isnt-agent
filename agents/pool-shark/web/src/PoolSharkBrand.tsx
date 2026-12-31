export function PoolSharkBrand() {
  return (
    <>
      <div className="brand">
        <img className="brand-mark" src={`${import.meta.env.BASE_URL}assets/fin.svg`} alt="" />
        <span>Pool Shark</span>
      </div>
      <span className="coverage">U.S. pool search</span>
    </>
  );
}
