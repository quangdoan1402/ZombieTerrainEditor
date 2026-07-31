/* ------------------------------------------------------------------------------
*
* File: CDiffusionSolver.hpp
*
* Author: Quang Doan
*   (based on code by Marissa Gee)
*
* Description: This is a class for solving the diffusion of a given 
population/density over time and space.
* It works on a initial 2D regular grid and uses a 5 point stencil.
* It assumes equal spacing in the horizontal and vertical directions.
* It allows for different start time, endtime and timestep size.
* The boundary condition is given through either an 2D array or a function.
* The initial condition is given through either an 2D array or a function.
* The solution to the Diffusion is stored in the 3D fPrimary grid containing
information of the location and the time slice.
* The boundary is considered to be the outer perimeter of the grid, contains
a helper function that check whether a point is the interior or boundary.
*
* ==============================================================================
*/

#ifndef CDIFFUSIONSOLVER_HPP
#define CDIFFUSIONSOLVER_HPP

/** ------ Libraries ---------------------------------------------------------*/


/** ------ Project-specific header files -------------------------------------*/
#include "GlobalConfigurations.hpp"
#include "MemoryAllocations.hpp"

class CDiffusionSolver
{
  public:
    /** ========================================================================
      Constructors
    ==========================================================================*/
    /** Default Constructor */
    CDiffusionSolver() = default;

    /**
     * The CDiffusionSolver Constructor
     * @param aPrimary pointer to 3D grid object containing the primary grid
     *           on which the Diffusion equation is solved
     * @param aInitial  pointer to array defining the intial condition of the
     *           primary grid (t=0)
     * @param aBoundary  pointer to array defining the boundary condition of the
     *           primary grid
     * @param aNt  number of timesteps
     * @param aNx  number of grid points in a given axis (aNx^2 would be the total
     *           grid points)
     * @param aKappa value of diffusion coefficient
     */

     // array-based constructor
    CDiffusionSolver(const std::shared_ptr<memory::array2D_t<double>> aInitial,
                     const std::shared_ptr<memory::array2D_t<double>> aBoundary,
                     const int aNt, const double aMinTime, const double aMaxTime,
                     const int aNx, const double aPhysMin, const double aPhysMax, 
                     const double aKappa);

     // function-based constructor
    CDiffusionSolver(const std::function<double(double, double)> aInitial,
                     const std::function<double(double, double)> aBoundary,
                     const int aNt, const double aMinTime, const double aMaxTime,
                     const int aNx, const double aPhysMin, const double aPhysMax,
                     const double aKappa);

    /** ========================================================================
      Compute functions
    ==========================================================================*/
    /**
     * This function computes the PDE solution using the Crank-Nicolson/Explicit Approximation.
     *
     * The solution is stored in fPrimary (accessible by getValue/setValue).
     */

     bool stabilityCheck() const;
     std::shared_ptr<memory::array3D_t<double>> returnArray();

     void solve(); //Use Crank-Nicolson, slower
     void solveExplicit(); //Use explicit method, faster
     void writeToFile(const std::string aFilename);

  private:
    // Grid size and distance between two adjacent point
    double fH;
    int fNx;
    double fKappa; // Diffusion constant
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

    /** A shared pointer to a CGrid for the solution of the Diffusion Equation */
    std::shared_ptr<memory::array3D_t<double>> fPrimary;
    /** Array representing the boundary condition*/
    std::shared_ptr<memory::array2D_t<double>> fBoundary;
    /** Array representing the initial condition*/
    std::shared_ptr<memory::array2D_t<double>> fInitial;
    
    /**
     * A helper function to figure out if grid point (aI,aJ) is in the interior (not boundary).
     * @param aI int x logical coordinate
     * @param aJ int y logical coordinate
     */
    bool inInterior(const int aI, const int aJ) const;

    // A helper function to initialize the grid
    void initialize();

    /*Getter and Setters*/
    /**
     * A helper function to figure out if grid point (aI,aJ) is in the interior (not boundary).
     * @param aI int x logical coordinate
     * @param aJ int y logical coordinate
     * @param aK int t time step
     */
    double getPrimary(int aI, int aJ, int aK) const;
    void setPrimary(double value, int aI, int aJ, int aK);

    /**
     * A helper function to figure out if grid point (aI,aJ) is in the interior (not boundary).
     * @param aI int x logical coordinate
     * @param aJ int y logical coordinate
     */
    double getInitial(int aI, int aJ) const;
    double getBoundary(int aI, int aJ) const; 
    
};
/** ============================================================================
  Getters and Setters
==============================================================================*/
// Getter for a fPrimary cell
inline
double CDiffusionSolver::getPrimary(int aI, int aJ, int aK) const {
    return (*fPrimary)[aK][aI][aJ];
}

// Setter for a fPrimary cell
inline
void CDiffusionSolver::setPrimary(double value, int aI, int aJ, int aK) {
    (*fPrimary)[aK][aI][aJ] = value;
    
}

// Getter for a fInitial cell
inline
double CDiffusionSolver::getInitial(int aI, int aJ) const {
    if (inInterior(aI,aJ)){
        return (*fInitial)[aI][aJ];
    } else { //AI suggests to throw an exception
        throw std::out_of_range("Value outside of bounds.");
    }
}

// Getter for a fBoundary cell
inline
double CDiffusionSolver::getBoundary(int aI, int aJ) const {
    if (!inInterior(aI,aJ)){
        return (*fBoundary)[aI][aJ];
    } else { //AI suggests to throw an exception
        throw std::out_of_range("Value outside of bounds.");
    }
}

/** ============================================================================
  Inline function definitions
==============================================================================*/

/* Compute if gridpoint [aI,aJ] is inside the domain */
inline
bool CDiffusionSolver::inInterior(const int aI, const int aJ) const {
  if (aI >= 1 && aI < fNx - 1 && aJ >=1 && aJ < fNx - 1) {
    return true;
  }
  return false;
}

/*Check if time step size satisfy the stability condition*/
inline
bool CDiffusionSolver::stabilityCheck() const {
  // Returns true if the CFL stability condition is met
  return ((fKappa * fDeltaT) / (fH * fH) <= 0.25);
}

/*A helper function that return the array*/
inline
std::shared_ptr<memory::array3D_t<double>> CDiffusionSolver::returnArray() {
    return fPrimary;
}

#endif
