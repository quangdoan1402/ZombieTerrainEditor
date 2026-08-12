/* ------------------------------------------------------------------------------
*
* File: CTimeDependentHJBSolver.hpp
*
* Author: Quang Doan
*   (based on code by Marissa Gee)
*
* Description: This is a class for solving the time dependent HJB Equation of a given value function.
* It assumes equal spacing in the horizontal and vertical directions.
* It allows for different start time, endtime and timestep size.
* The running cost is given through either an 3D array or a function.
* The target set is given through either an 2D array or a function.
* The speed is given through either an 2D array or a function.
* The solution to the value function is stored in the 3D fPrimary grid containing
information of the location and the time slice.
*
* NOTE: Vendored copy from the ZombieModeling repo (commit fa78265) for the
* Terrain Editor's solver_cli. Local addition: returnValueArray().
*
* ==============================================================================
*/

#ifndef CTIMEDEPENDENTHJBSOLVER_HPP
#define CTIMEDEPENDENTHJBSOLVER_HPP

/** ------ Libraries ---------------------------------------------------------*/
/** ------ Project-specific header files -------------------------------------*/
#include "GlobalConfigurations.hpp"
#include "MemoryAllocations.hpp"

class CTimeDependentHJBSolver
{
  public:
    /** ========================================================================
      Constructors
    ==========================================================================*/
    /** Default Constructor */
    CTimeDependentHJBSolver() = default;

    /**
     * The CTimeDependentHJBSolver Constructor
     * @param aPrimary pointer to 3D grid object containing the primary grid
     *           on which the Diffusion equation is solved
     * @param aSpeed  pointer to array defining the speed of the grid (t=0)
     * @param aTarget  pointer to array defining the target set
     * @param aNt  number of timesteps
     * @param aNx  number of grid points in a given axis (aNx^2 would be the total
     *           grid points)
     * @param aTimeMin start time
     * @param aTimeMax  end time
     * @param aPhysMin  start grid position
     * @param aPhysMax  end grid position
     */

     // function-based constructor
    CTimeDependentHJBSolver(const std::function<double(double, double, double)> aRunningCost,
                            const std::function<double(double, double)> aSpeed,
                            const std::function<double(double, double)> aTargetSet,
                            const std::function<double(double, double)> aTerrain,
                            const int aNt, const double aTimeMin, const double aTimeMax,
                            const int aNx, const double aPhysMin, const double aPhysMax);

     // hybrid constructor                        
    CTimeDependentHJBSolver(const std::shared_ptr<memory::array3D_t<double>> aRunningCost,
                            const std::function<double(double, double)> aSpeed,
                            const std::function<double(double, double)> aTargetSet,
                            const std::function<double(double, double)> aTerrain,
                            const int aNt, const double aTimeMin, const double aTimeMax,
                            const int aNx, const double aPhysMin, const double aPhysMax);

     // hybrid v2 constructor                        
    CTimeDependentHJBSolver(const std::function<double(double, double, double)> aRunningCost,
                            const std::shared_ptr<memory::array2D_t<double>> aSpeed,
                            const std::function<double(double, double)> aTargetSet,
                            const std::shared_ptr<memory::array2D_t<double>> aTerrain,
                            const int aNt, const double aTimeMin, const double aTimeMax,
                            const int aNx, const double aPhysMin, const double aPhysMax);

    // array-based constructor
    CTimeDependentHJBSolver(const std::shared_ptr<memory::array3D_t<double>> aRunningCost,
                            const std::shared_ptr<memory::array2D_t<double>> aSpeed,
                            const std::shared_ptr<memory::array2D_t<bool>> aTargetSet,
                            const std::shared_ptr<memory::array2D_t<double>> aTerrain,
                            const int aNt, const double aTimeMin, const double aTimeMax,
                            const int aNx, const double aPhysMin, const double aPhysMax);

    /** ========================================================================
      Compute functions
    ==========================================================================*/
    /**
     * This function computes the Value Function using the Explicit Approximation by
     * iterating backward from the end time.
     *
     * The solution is stored in fPrimary (accessible by getPrimary/setPrimary).
     */

     void solve();

    /* Local addition (not in ZombieModeling): expose the solved value function.
       Slice 0 is the fully-solved start-time slice since solve() runs backward. */
    std::shared_ptr<memory::array3D_t<double>> returnValueArray() const { return fPrimary; }

    /* Local addition: the dynamic stand-in for +infinity chosen in initialize().
       Downstream consumers must scale any magnitude-based "unreachable" test off
       this per-run value rather than a hard-coded threshold. */
    double getLargeNumber() const { return fLargeNumber; }

     void writeToFile(const std::string aFilename);

  private:
    // Grid size and distance between two adjacent point
    double fH;
    int fNx;

    // Dynamic terminal-condition stand-in for +infinity (set in initialize())
    double fLargeNumber = 0.0;
    
    // Timestep size and number of timesteps
    double fDeltaT;
    int fNt;

    /* Physical bounds on the grid */
    double fMinX;
    double fMinY;
    double fMaxX;
    double fMaxY;
    
    /* Bounds on the time*/
    double fMinTime;
    double fMaxTime;

    /** A shared pointer to the solution of the Value function */
    std::shared_ptr<memory::array3D_t<double>> fPrimary;
    /** Array representing the running cost */
    std::shared_ptr<memory::array3D_t<double>> fRunningCost;
    /** Array representing the speed */
    std::shared_ptr<memory::array2D_t<double>> fSpeed;
    /** Array representing the terminal condition */
    std::shared_ptr<memory::array2D_t<double>> fTerminal;
    /** Array representing the target set*/
    std::shared_ptr<memory::array2D_t<bool>> fTargetSet;
    /** Array representing the terrain exposure coefficient */
    std::shared_ptr<memory::array2D_t<double>> fTerrain;

    // Helper function to initialize the grid
    void initialize();   

    /**
     * Helper functions to calculate the gradient at [aI, aJ].
     * @param aI int x logical coordinate
     * @param aJ int y logical coordinate
     * @param aK int k time step
     */
    
    double upwindDifferenceX(const int aI, const int aJ, const int aK);
    double upwindDifferenceY(const int aI, const int aJ, const int aK);
    double normGradient(const int aI, const int aJ, const int aK);
   
    /*Getter and Setters*/
    /**
     * @param value input value
     * @param aI int x logical coordinate
     * @param aJ int y logical coordinate
     * @param aK int t time step
     */

    double getPrimary(int aI, int aJ, int aK) const;
    void setPrimary(double value, int aI, int aJ, int aK);

    double getRunningCost(int aI, int aJ, int aK) const;
    void setRunningCost(double value, int aI, int aJ, int aK);

    double getSpeed(int aI, int aJ) const;
    void setSpeed(double value, int aI, int aJ);

    double getTerrain(int aI, int aJ) const;
    void setTerrain(double value, int aI, int aJ);

    double getTerminal(int aI, int aJ) const;
    void setTerminal(double value, int aI, int aJ);

    bool getTargetSet(int aI, int aJ) const; 
    void setTargetSet(double value, int aI, int aJ);
    
};
/** ============================================================================
  Getters and Setters
==============================================================================*/
// Getter for a fPrimary cell
inline
double CTimeDependentHJBSolver::getPrimary(int aI, int aJ, int aK) const {
    return (*fPrimary)[aK][aI][aJ];
}

// Setter for a fPrimary cell
inline
void CTimeDependentHJBSolver::setPrimary(double value, int aI, int aJ, int aK) {
    (*fPrimary)[aK][aI][aJ] = value;
    
}

// Getter for a fRunningCost cell
inline
double CTimeDependentHJBSolver::getRunningCost(int aI, int aJ, int aK) const {
    return (*fRunningCost)[aK][aI][aJ];
}

// Setter for a fRunningCost cell
inline
void CTimeDependentHJBSolver::setRunningCost(double value, int aI, int aJ, int aK) {
    (*fRunningCost)[aK][aI][aJ] = value;  
}

// Getter for a fSpeed cell
inline
double CTimeDependentHJBSolver::getSpeed(int aI, int aJ) const {
        return (*fSpeed)[aI][aJ];
}

// Setter for a fSpeed cell
inline
void CTimeDependentHJBSolver::setSpeed(double value, int aI, int aJ) {
    (*fSpeed)[aI][aJ] = value;  
}

// Getter for a fTerrain cell
inline
double CTimeDependentHJBSolver::getTerrain(int aI, int aJ) const {
        return (*fTerrain)[aI][aJ];
}

// Setter for a fSpeed cell
inline
void CTimeDependentHJBSolver::setTerrain(double value, int aI, int aJ) {
    (*fTerrain)[aI][aJ] = value;  
}


// Getter for a fTargetSet cell
inline
bool CTimeDependentHJBSolver::getTargetSet(int aI, int aJ) const {
        return (*fTargetSet)[aI][aJ];
}

// Setter for a fTargetSet cell
inline
void CTimeDependentHJBSolver::setTargetSet(double value, int aI, int aJ) {
    (*fTargetSet)[aI][aJ] = value;  
}

// Getter for a fTerminal cell
inline
double CTimeDependentHJBSolver::getTerminal(int aI, int aJ) const {
        return (*fTerminal)[aI][aJ];
}

// Setter for a fTerminal cell
inline
void CTimeDependentHJBSolver::setTerminal(double value, int aI, int aJ) {
    (*fTerminal)[aI][aJ] = value;  
}

#endif
