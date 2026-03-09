import { expect } from "chai";
import hre from "hardhat";
import { Signer } from "ethers";
import { parseEther } from "ethers/lib/utils";
import { deploy } from "./utils/contracts";
import { BondController, BondFactory, MockRebasingERC20, Tranche, TrancheFactory } from "../typechain";

describe.skip("Zero-ratio maturity brick (permissionless config, pre-patch proof)", () => {
  it("pre-patch: createBond([500,0,500]) bricks mature() and economically blocks single-tranche holder", async () => {
    const signers: Signer[] = await hre.ethers.getSigners();
    const [creator, victimDepositor, holder] = signers;

    // Real protocol deployment path: implementation -> factories -> permissionless createBond
    const trancheImpl = <Tranche>await deploy("Tranche", creator, []);
    const trancheFactory = <TrancheFactory>await deploy("TrancheFactory", creator, [trancheImpl.address]);
    const bondImpl = <BondController>await deploy("BondController", creator, []);
    const bondFactory = <BondFactory>await deploy("BondFactory", creator, [bondImpl.address, trancheFactory.address]);
    const collateral = <MockRebasingERC20>await deploy("MockRebasingERC20", creator, ["Mock", "MOCK", 18]);

    const now = (await hre.ethers.provider.getBlock("latest")).timestamp;
    const maturityDate = now + 3600;

    // Permissionless creator chooses zero middle ratio.
    const tx = await bondFactory.connect(creator).createBond(collateral.address, [500, 0, 500], maturityDate);
    const receipt = await tx.wait();
    const newBondAddress = receipt.events?.find((e) => e.args?.newBondAddress)?.args?.newBondAddress;
    expect(newBondAddress).to.properAddress;

    const bond = <BondController>await hre.ethers.getContractAt("BondController", newBondAddress);
    const trancheA = <Tranche>await hre.ethers.getContractAt("Tranche", (await bond.tranches(0)).token);
    const trancheB = <Tranche>await hre.ethers.getContractAt("Tranche", (await bond.tranches(1)).token); // zero-ratio tranche
    const trancheZ = <Tranche>await hre.ethers.getContractAt("Tranche", (await bond.tranches(2)).token);

    // Third-party victim deposits normal collateral.
    const depositAmount = parseEther("1000");
    await collateral.mint(await victimDepositor.getAddress(), depositAmount);
    await collateral.connect(victimDepositor).approve(bond.address, depositAmount);
    await bond.connect(victimDepositor).deposit(depositAmount);

    // Holder only owns A-tranche (realistic secondary buyer profile).
    const holderA = parseEther("100");
    await trancheA.connect(victimDepositor).transfer(await holder.getAddress(), holderA);
    expect(await trancheB.totalSupply()).to.equal(0);
    expect(await trancheZ.balanceOf(await holder.getAddress())).to.equal(0);

    // Pre-maturity: holder of a single tranche cannot early redeem due strict ratio requirements.
    await expect(bond.connect(holder).redeem([holderA, 0, 0])).to.be.revertedWith(
      "BondController: Invalid redemption ratio",
    );

    // After maturity timestamp, any caller can attempt mature(), but this config reverts.
    await hre.network.provider.send("evm_increaseTime", [4000]);
    await hre.network.provider.send("evm_mine");

    await expect(bond.connect(holder).mature()).to.be.reverted;

    // Economic blockage evidence: holder has no collateral and bond still holds funds.
    const holderCollateralBefore = await collateral.balanceOf(await holder.getAddress());
    const bondCollateral = await collateral.balanceOf(bond.address);
    expect(holderCollateralBefore).to.equal(0);
    expect(bondCollateral).to.be.gt(0);

    // Because mature() is bricked, mature redemption path remains unavailable.
    await expect(bond.connect(holder).redeemMature(trancheA.address, holderA)).to.be.revertedWith(
      "BondController: Bond is not mature",
    );
  });
});
